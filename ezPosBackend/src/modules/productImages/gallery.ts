import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { db } from "../../db/schema/index.js";
import { getEntitlements } from "../../services/entitlements.js";
import { BadRequestError, ConflictError } from "../../utils/handleError.js";
import { publicMediaUrl } from "../../services/objectStorage.js";
import { emitWebhookEventInTx } from "../webhooks/webhookDelivery.service.js";
import { env } from "../../config/env.js";
import type { ProductType } from "../addProduct/schemas/product.schema.js";
import { delivery } from "./storage.js";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Draft = NonNullable<ProductType["gallery"]>;
export function limits(plan: Awaited<ReturnType<typeof getEntitlements>>) {
  const l = plan.plan?.limits;
  return {
    library: plan.plan?.features?.mediaLibrary !== false,
    editing: plan.plan?.features?.mediaEditing !== false,
    product: l?.maxProductImages ?? 30,
    variant: l?.maxVariantImages ?? 30,
    batch: l?.maxMediaBatch ?? 12,
    file:
      Math.min(
        l?.maxMediaFileMb ?? env.mediaMaxUploadMb,
        env.mediaMaxUploadMb,
      ) * 1048576,
    quota: l?.maxMediaStorageMb != null ? l.maxMediaStorageMb * 1048576 : null,
  };
}
type Link = {
  product_id: number;
  variant_id: number | null;
  option_id: number | null;
  id: number;
  asset_id: string | null;
  image_url: string;
  alt: string;
  caption: string;
  visible: boolean;
  sort_order: number;
  is_primary: boolean;
  width: number;
  height: number;
};
const scope = (r: Link) =>
  r.variant_id ? "v:" + r.variant_id : r.option_id ? "o:" + r.option_id : "p";
const identifier = (r: Link) =>
  r.asset_id || "legacy-" + (r.variant_id ? "v" : "p") + "-" + r.id;
function legacy(r: Link, b: number) {
  if (
    r.image_url.startsWith("businesses/" + b + "/products/") &&
    !r.image_url.includes("..")
  )
    return publicMediaUrl(r.image_url);
  return /^(https?:\/\/|\/(?!\/))/i.test(r.image_url) ? r.image_url : "";
}
const privateUrl = (r: Link, b: number, size: string) =>
  r.asset_id ? "/media/file/" + r.asset_id + "/" + size : legacy(r, b);
export async function loadGalleries(
  tx: Tx | typeof db,
  b: number,
  ids?: number[],
  visible = false,
  primaryOnly = false,
) {
  const result = new Map<number, Map<string, Link[]>>();
  if (ids && !ids.length) return result;
  const links =
    await tx.execute<Link>(sql`select ${primaryOnly ? sql`distinct on(l.product_id,l.variant_id,l.option_id)` : sql.empty()} l.*,a.width,a.height from media_links l
 left join media_assets a on a.id=l.asset_id and a.business_id=l.business_id
 where l.business_id=${b} and (l.asset_id is null or a.state='ready')
 ${
   ids
     ? sql`and l.product_id in (${sql.join(
         ids.map((id) => sql`${id}`),
         sql`,`,
       )})`
     : sql.empty()
 }
 ${visible ? sql`and l.visible` : sql.empty()}
 order by l.product_id,l.variant_id,l.option_id,${primaryOnly ? sql`l.is_primary desc nulls last,` : sql.empty()}l.sort_order,l.id`);
  for (const r of links.rows) {
    const groups = result.get(r.product_id) ?? new Map<string, Link[]>();
    const key = scope(r);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
    result.set(r.product_id, groups);
  }
  return result;
}
type Groups = Map<string, Link[]> | undefined;
export function resolveGallery(
  groups: Groups,
  variant?: number,
  options: number[] = [],
) {
  const rows =
    groups?.get("v:" + variant) ??
    [...options]
      .sort((a, b) => a - b)
      .map((id) => groups?.get("o:" + id))
      .find(Boolean) ??
    groups?.get("p") ??
    [];
  const primary = rows.find((r) => r.is_primary) ?? rows[0];
  return primary ? [primary, ...rows.filter((r) => r !== primary)] : [];
}
export function thumbnail(
  groups: Groups,
  b: number,
  v?: number,
  opts?: number[],
) {
  const first = resolveGallery(groups, v, opts)[0];
  return first ? privateUrl(first, b, "thumbnail") : null;
}
export function publicGallery(
  groups: Groups,
  b: number,
  v?: number,
  opts?: number[],
) {
  return resolveGallery(groups, v, opts)
    .map((r, sortOrder) => {
      const url = (size: string) =>
        r.asset_id ? delivery(r.asset_id, size) : legacy(r, b);
      return {
        id: identifier(r),
        sortOrder,
        isPrimary: sortOrder === 0,
        url: url("medium"),
        thumbnailUrl: url("thumbnail"),
        small: url("small"),
        large: url("large"),
        alt: r.alt,
        caption: r.caption,
        width: r.width,
        height: r.height,
      };
    })
    .filter((i) => i.url);
}
export async function editGallery(
  b: number,
  p: number,
  revision: number,
): Promise<Draft> {
  const groups = (await loadGalleries(db, b, [p])).get(p);
  const items: Draft["items"] = [];
  for (const [scope, rows] of groups ?? []) {
    const primary = rows.find((r) => r.is_primary) ?? rows[0];
    for (const r of rows)
      items.push({
        scope,
        id: identifier(r),
        alt: r.alt,
        caption: r.caption,
        visible: r.visible,
        primary: r === primary,
        preview: privateUrl(r, b, "medium"),
      });
  }
  return { revision, items };
}
export async function bump(tx: Tx, b: number, p: number) {
  const row = await tx.execute(
    sql`update products set media_revision=media_revision+1 where business_id=${b} and id=${p} returning media_revision`,
  );
  await emitWebhookEventInTx(tx, b, "product.media.updated", {
    eventId: randomUUID(),
    productId: p,
    mediaRevision: row.rows[0]?.media_revision,
  });
}
export async function saveGallery(
  tx: Tx,
  b: number,
  p: number,
  draft: Draft | undefined,
) {
  if (!draft) return;
  const current = await tx.execute(
    sql`select media_revision from products where id=${p} and business_id=${b} for update`,
  );
  if (current.rows[0]?.media_revision !== draft.revision)
    throw new ConflictError(
      "Images changed. Reload before editing this gallery.",
    );
  const old = (await loadGalleries(tx, b, [p])).get(p);
  if (!draft.items.length && !old) return;
  const allowed = new Set(["p"]);
  const combos = new Map<string, string>();
  const variants = await tx.execute<{ id: number; options: number[] }>(
    sql`select v.id,array_remove(array_agg(o.option_id order by o.option_id),null) options from product_variants v left join variant_values o on o.variant_id=v.id where v.business_id=${b} and v.product_id=${p} group by v.id`,
  );
  for (const v of variants.rows) {
    allowed.add("v:" + v.id);
    for (const o of v.options) allowed.add("o:" + o);
    combos.set("n:" + v.options.join(","), "v:" + v.id);
  }
  const previous = [...(old?.values() ?? [])].flat();
  if (
    draft.items.length === previous.length &&
    draft.items.every((item, index) => {
      const r = previous[index]!;
      return (
        item.scope === scope(r) &&
        item.id === identifier(r) &&
        item.primary === r.is_primary &&
        item.alt === r.alt &&
        item.visible === r.visible &&
        item.caption === r.caption
      );
    })
  )
    return;
  const policy = limits(await getEntitlements(b, tx));
  const groups = new Map<string, Draft["items"]>();
  const ids = new Set<string>();
  for (const item of draft.items) {
    const key = combos.get(item.scope) ?? item.scope;
    if (!allowed.has(key))
      throw new BadRequestError(
        "Invalid image assignment. Check the selected variants.",
      );
    const group = groups.get(key) ?? [];
    if (group.some((i) => i.id === item.id))
      throw new BadRequestError("Duplicate gallery image.");
    if (!item.id.startsWith("legacy-")) ids.add(item.id);
    group.push(item);
    groups.set(key, group);
  }
  if (ids.size) {
    const assets = await tx.execute(
      sql`select id from media_assets where business_id=${b} and state='ready' and id in (${sql.join(
        [...ids].map((id) => sql`${id}`),
        sql`,`,
      )}) order by id for share`,
    );
    if (assets.rows.length !== ids.size)
      throw new BadRequestError("An image is no longer available.");
  }
  await tx.execute(
    sql`delete from product_images where business_id=${b} and product_id=${p}`,
  );
  await tx.execute(
    sql`delete from variant_images where business_id=${b} and variant_id in (select id from product_variants where product_id=${p} and business_id=${b})`,
  );
  for (const [key, group] of groups) {
    const prior = old?.get(key) ?? [];
    if (
      group.length >
      Math.max(prior.length, key === "p" ? policy.product : policy.variant)
    )
      throw new BadRequestError("Gallery exceeds the plan allowance.");
    const primary = group.find((i) => i.primary) ?? group[0];
    const variant = key.startsWith("v:");
    const target = Number(key.slice(2)) || null;
    const values = group.map((item, index) => {
      const previous = prior.find((r) => identifier(r) === item.id);
      const legacy = item.id.startsWith("legacy-");
      if (legacy && !previous)
        throw new BadRequestError("Invalid legacy image.");
      const columns = variant ? sql`${target}` : sql`${p},${target}`;
      return sql`(${previous ? sql`${previous.id}` : sql`default`},${b},${columns},${legacy ? null : item.id},${legacy ? previous!.image_url : delivery(item.id, "medium")},${item.alt},${item.caption},${item.visible},${index},${item === primary})`;
    });
    await tx.execute(
      sql`insert into ${variant ? sql`variant_images(id,business_id,variant_id,` : sql`product_images(id,business_id,product_id,option_id,`}asset_id,image_url,alt,caption,visible,sort_order,is_primary) values ${sql.join(values, sql`,`)}`,
    );
  }
  await bump(tx, b, p);
}
