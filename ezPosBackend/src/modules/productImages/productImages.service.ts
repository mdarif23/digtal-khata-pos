import { randomUUID } from "node:crypto";
import { sql, and, asc, eq, isNull } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { productImages as images } from "../../db/schema/productImages.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";
import { env } from "../../config/env.js";
import { ingest } from "./assets.js";
import { hash } from "./process.js";
import { editGallery, saveGallery, limits } from "./gallery.js";
import { getEntitlements } from "../../services/entitlements.js";
import { recordAuditInTx } from "../../services/audit.js";
type Owner = { businessId: number; productId: number; actorUserId: number };
const digest = (key: string) => hash(Buffer.from(key));
async function revision(b: number, p: number) {
  const [row] = (
    await db.execute<{ media_revision: number }>(
      sql`select media_revision from products where business_id=${b} and id=${p}`,
    )
  ).rows;
  if (!row) throw new NotFoundError("Product not found.");
  return row.media_revision;
}
// Keep the existing PUT/register handshake, but never grant a browser bucket access.
export async function presignProductImage(
  input: Owner & { contentType: string; sizeBytes: number; maxMb: number },
) {
  const {
    businessId: b,
    productId: p,
    actorUserId: user,
    contentType: mime,
    sizeBytes: bytes,
  } = input;
  await revision(b, p);
  if (
    !["image/jpeg", "image/png", "image/webp", "image/avif"].includes(mime) ||
    !Number.isInteger(bytes) ||
    bytes <= 0 ||
    bytes > limits(await getEntitlements(b)).file
  )
    throw new BadRequestError("Invalid image type or size.");
  const objectKey = randomUUID();
  await db.execute(
    sql`insert into media_upload_sessions(token_hash,business_id,product_id,actor,mime,bytes) values(${digest(objectKey)},${b},${p},${user},${mime},${bytes})`,
  );
  return {
    objectKey,
    uploadUrl: env.backendUrl + "/api/media/session/" + objectKey,
    expiresIn: 600,
  };
}
export async function acceptUpload(key: string, body: Buffer) {
  const [s] = (
    await db.execute<{
      business_id: number;
      actor: number;
      mime: string;
      bytes: number;
    }>(
      sql`select * from media_upload_sessions where token_hash=${digest(key)} and expires_at>now() and asset_id is null`,
    )
  ).rows;
  if (!s || !Buffer.isBuffer(body) || body.length !== s.bytes)
    throw new BadRequestError("Invalid or expired upload.");
  const id = await ingest(
    s.business_id,
    s.actor,
    body,
    "Product image",
    s.mime,
  );
  const saved = await db.execute(
    sql`update media_upload_sessions set asset_id=${id} where token_hash=${digest(key)} and asset_id is null and expires_at>now()`,
  );
  if (!saved.rowCount) throw new BadRequestError("Expired upload.");
}
export async function listProductImages(b: number, p: number) {
  await revision(b, p);
  return db
    .select()
    .from(images)
    .where(
      and(
        eq(images.businessId, b),
        eq(images.productId, p),
        isNull(images.optionId),
      ),
    )
    .orderBy(asc(images.sortOrder));
}
export async function registerProductImage(
  input: Owner & { objectKey: string; contentType: string },
) {
  const { businessId: b, productId: p, actorUserId: user } = input;
  const draft = await editGallery(b, p, await revision(b, p));
  return db.transaction(async (tx) => {
    const [s] = (
      await tx.execute<{ asset_id: string }>(
        sql`delete from media_upload_sessions where token_hash=${digest(input.objectKey)} and business_id=${b} and actor=${user} and product_id=${p} and expires_at>now() and asset_id is not null returning asset_id`,
      )
    ).rows;
    if (!s) throw new BadRequestError("Invalid or expired upload.");
    if (!draft.items.some((i) => i.scope === "p" && i.id === s.asset_id)) {
      draft.items.push({
        id: s.asset_id,
        scope: "p",
        primary: false,
        alt: "",
        caption: "",
        visible: true,
      });
      await saveGallery(tx, b, p, draft);
    }
    const [row] = await tx
      .select()
      .from(images)
      .where(
        and(
          eq(images.businessId, b),
          eq(images.productId, p),
          isNull(images.optionId),
          eq(images.assetId, s.asset_id),
        ),
      );
    await recordAuditInTx(tx, {
      businessId: b,
      actorUserId: user,
      action: "product.image.assigned",
      entityType: "product",
      entityId: p,
      metadata: { imageId: row!.id },
    });
    return row!;
  });
}
export async function deleteProductImage(input: Owner & { imageId: number }) {
  const { businessId: b, productId: p, imageId } = input;
  const draft = await editGallery(b, p, await revision(b, p));
  const row = (await listProductImages(b, p)).find((i) => i.id === imageId);
  if (!row) throw new NotFoundError("Image not found.");
  draft.items = draft.items.filter(
    (i) => i.scope !== "p" || i.id !== (row.assetId ?? "legacy-p-" + imageId),
  );
  await db.transaction(async (tx) => {
    await saveGallery(tx, b, p, draft);
    await recordAuditInTx(tx, {
      businessId: b,
      actorUserId: input.actorUserId,
      action: "product.image.removed",
      entityType: "product",
      entityId: p,
      metadata: { imageId },
    });
  });
  return { imageId };
}
