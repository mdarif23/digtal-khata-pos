import express from "express";
import { pipeline } from "node:stream/promises";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { rateLimit } from "express-rate-limit";
import { db } from "../../db/schema/index.js";
import { env } from "../../config/env.js";
import { requireAuth } from "../../middleware/auth.js";
import { requireLocationAccess } from "../../middleware/location.js";
import {
  getBusinessId,
  requireBusinessContext,
  requireFullAccess,
} from "../../middleware/business.js";
import {
  requirePermission,
  requireAnyPermission,
} from "../../middleware/permissions.js";
import {
  assertWithinMediaQuota,
  getEntitlements,
  getMediaStorageBytes,
} from "../../services/entitlements.js";
import { recordAuditInTx } from "../../services/audit.js";
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  ForbiddenError,
} from "../../utils/handleError.js";
import { delivery, storage } from "./storage.js";
import { ingest, objectKey } from "./assets.js";
import { limits } from "./gallery.js";
import { downloadImage, sizes } from "./process.js";

const router = express.Router();
const read = [
  requireAuth,
  requireBusinessContext(),
  requireLocationAccess(),
  requireAnyPermission(["products.view", "products.create", "products.edit"]),
] as const;
const write = [
  ...read,
  requireFullAccess,
  requireAnyPermission(["products.create", "products.edit"]),
  rateLimit({
    windowMs: 60000,
    limit: 60,
    keyGenerator: (req) => String(getBusinessId(req)),
  }),
] as const;
const published = sql`exists(select 1 from media_links l join products p on p.id=l.product_id and p.business_id=l.business_id
 where exists(select 1 from businesses b where b.id=a.business_id and b.status='active' and b.mode in ('online_only','omnichannel')) and l.asset_id=a.id and l.business_id=a.business_id and l.visible and p.status='active'
 and (l.variant_id is null or exists(select 1 from product_variants v where v.id=l.variant_id and v.status='active'))
 and (l.option_id is null or exists(select 1 from variant_values vv join product_variants v on v.id=vv.variant_id where vv.option_id=l.option_id and v.product_id=p.id and v.status='active'))
 and (exists(select 1 from storefront_product_visibility pv join storefronts s on s.id=pv.storefront_id where pv.product_id=p.id and pv.business_id=p.business_id and s.business_id=p.business_id and pv.published and s.status='published')
 or exists(select 1 from storefront_api_keys k where k.business_id=p.business_id and k.revoked_at is null)
 or exists(select 1 from integrations i where i.business_id=p.business_id and i.status='connected' and i.platform::text='woocommerce')))`;

for (const isPublic of [true, false]) {
  router.get(
    "/api/media/" + (isPublic ? "public" : "file") + "/:id/:size",
    ...(isPublic ? [] : read),
    async (req, res) => {
      const id = String(req.params.id),
        size = String(req.params.size);
      if (
        !z.string().uuid().safeParse(id).success ||
        !size ||
        !Object.hasOwn(sizes, size)
      )
        throw new NotFoundError("Image unavailable.");
      const [a] = (
        await db.execute<{
          business_id: number;
          location: string;
          provider: string;
        }>(
          sql`select a.business_id,a.location,a.provider from media_assets a where id=${id} and state='ready' and ${isPublic ? published : sql`a.business_id=${getBusinessId(req)}`}`,
        )
      ).rows;
      if (!a) throw new NotFoundError("Image unavailable.");
      const stream = await storage(a.location, a.provider).stream(
        objectKey(a.business_id, id!, size),
      );
      res.set({
        "Content-Type": "image/webp",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "cross-origin",
        "Cache-Control": isPublic
          ? "public,max-age=60,must-revalidate"
          : "private,no-store",
      });
      await pipeline(stream, res);
    },
  );
}
router.get("/api/media/usage", ...read, async (req, res) => {
  const b = getBusinessId(req);
  const [plan, used] = await Promise.all([
    getEntitlements(b),
    getMediaStorageBytes(b),
  ]);
  res.json({ limits: limits(plan), used });
});
router.get("/api/media", ...read, async (req, res) => {
  const b = getBusinessId(req);
  const query = z
    .object({
      page: z.coerce.number().int().min(1).max(100000).default(1),
      q: z.string().max(150).default(""),
      sort: z.enum(["recent", "name", "size"]).default("recent"),
      usage: z.enum(["all", "used", "unused", "trash"]).default("all"),
      mime: z.string().default(""),
      since: z.string().date().optional(),
      min: z.coerce.number().nonnegative().default(0),
    })
    .safeParse(req.query);
  if (!query.success) throw new BadRequestError("Invalid media filter.");
  const { page, q, sort, usage, mime, since, min } = query.data;
  const policy = limits(await getEntitlements(b));
  if (!policy.library && usage !== "unused" && usage !== "trash")
    throw new ForbiddenError(
      "Library browsing is disabled. Choose Unused or Trash to manage storage.",
    );
  const term = "%" + q + "%";
  const order = {
    recent: sql`a.created_at desc`,
    name: sql`a.filename`,
    size: sql`a.bytes desc`,
  }[sort];
  const rows = await db.execute<{
    id: string;
    public: boolean;
    total: number;
  }>(sql`select a.id,a.filename,a.mime,a.original_bytes,a.bytes,a.width,a.height,a.created_at,a.state,refs.uses,${published} as public,count(*) over()::int total
 from media_assets a cross join lateral (select coalesce(json_agg(json_build_object('product',p.name,'productId',p.id,'variant',v.sku,'option',o.value,'visible',l.visible)), '[]') uses,count(*) n,bool_or(p.name ilike ${term}) matches from media_links l join products p on p.id=l.product_id left join product_variants v on v.id=l.variant_id left join variant_options o on o.id=l.option_id where l.asset_id=a.id and l.business_id=a.business_id) refs
 where a.business_id=${b} and a.state=${usage === "trash" ? "deleting" : "ready"} and (a.filename ilike ${term} or refs.matches) and a.bytes>=${min}
 ${since ? sql`and a.created_at>=${since}` : sql.empty()} ${mime ? sql`and a.mime=${mime}` : sql.empty()}
 ${usage === "all" || usage === "trash" ? sql.empty() : usage === "used" ? sql`and refs.n>0` : sql`and refs.n=0`}
 order by ${order},a.id limit 24 offset ${(page - 1) * 24}`);
  res.json({
    items: rows.rows.map((r) => ({
      ...r,
      publicUrl: r.public ? delivery(r.id, "medium") : null,
    })),
    total: rows.rows[0]?.total ?? 0,
    used: await getMediaStorageBytes(b),
    limits: policy,
  });
});
router.post(
  "/api/media/upload",
  ...write,
  express.raw({
    type: "image/*",
    inflate: false,
    limit: env.mediaMaxUploadMb * 1048576,
  }),
  async (req, res) => {
    const b = getBusinessId(req);
    if (req.query.edited === "1" && !limits(await getEntitlements(b)).editing)
      throw new ForbiddenError("Photo editing is not included in your plan.");
    const id = await ingest(
      b,
      req.user!.id,
      req.body,
      String(req.query.name || "Image"),
      req.get("content-type")?.split(";")[0],
    );
    res.status(201).json({ id });
  },
);
router.post("/api/media/import", ...write, async (req, res) => {
  const b = getBusinessId(req);
  const url = String(req.body?.url ?? "");
  const data = await downloadImage(url, limits(await getEntitlements(b)).file);
  const id = await ingest(
    b,
    req.user!.id,
    data,
    new URL(url).pathname.split("/").pop() || "Imported image",
  );
  res.status(201).json({ id });
});
router.post(
  "/api/media/remove",
  ...read,
  requireFullAccess,
  requirePermission("products.edit"),
  async (req, res) => {
    const b = getBusinessId(req);
    const parsed = z
      .array(z.string().uuid())
      .min(1)
      .max(100)
      .safeParse(req.body?.ids);
    if (!parsed.success) throw new BadRequestError("Select up to 100 images.");
    await db.transaction(async (tx) => {
      for (const id of [...new Set(parsed.data)].sort()) {
        const row = await tx.execute(
          sql`select id from media_assets where id=${id} and business_id=${b} and state='ready' for update`,
        );
        if (!row.rowCount) throw new NotFoundError("Image unavailable.");
        const refs = await tx.execute(
          sql`select 1 from media_links where asset_id=${id} union all select 1 from media_upload_sessions where asset_id=${id} and expires_at>now() limit 1`,
        );
        if (refs.rowCount)
          throw new ConflictError(
            "Image still in use. Remove all assignments first.",
          );
        await tx.execute(
          sql`update media_assets set state='deleting',delete_at=now()+interval '7 days' where id=${id}`,
        );
      }
      await recordAuditInTx(tx, {
        businessId: b,
        actorUserId: req.user!.id,
        action: "media.removed",
        entityType: "business",
        entityId: b,
        metadata: { ids: parsed.data },
      });
    });
    res.json({ success: true });
  },
);
router.post(
  "/api/media/restore",
  ...read,
  requireFullAccess,
  requirePermission("products.edit"),
  async (req, res) => {
    const b = getBusinessId(req);
    const selection = z
      .array(z.string().uuid())
      .min(1)
      .max(100)
      .safeParse(req.body?.ids);
    if (!selection.success)
      throw new BadRequestError("Select up to 100 images.");
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(213,${b})`);
      const plan = await getEntitlements(b, tx);
      const used = await getMediaStorageBytes(b, tx);
      let bytes = 0;
      for (const id of [...new Set(selection.data)].sort()) {
        const [a] = (
          await tx.execute<{ bytes: string; checksum: string }>(
            sql`select bytes,checksum from media_assets where id=${id} and business_id=${b} and state='deleting' and delete_at>now() for update`,
          )
        ).rows;
        if (!a) throw new NotFoundError("Image unavailable.");
        bytes += Number(a.bytes);
        const duplicate = await tx.execute(
          sql`select 1 from media_assets where business_id=${b} and checksum=${a.checksum} and state in ('processing','ready')`,
        );
        if (duplicate.rowCount)
          throw new ConflictError(
            "An identical image already exists in the library.",
          );
        await tx.execute(
          sql`update media_assets set state='ready',delete_at=null where id=${id}`,
        );
      }
      assertWithinMediaQuota(plan, used, bytes);
      await recordAuditInTx(tx, {
        businessId: b,
        actorUserId: req.user!.id,
        action: "media.restored",
        entityType: "business",
        entityId: b,
        metadata: { ids: selection.data },
      });
    });
    res.json({ success: true });
  },
);
export default router;
