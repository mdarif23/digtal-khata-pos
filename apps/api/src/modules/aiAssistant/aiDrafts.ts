import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { aiActionProposals as proposals } from "../../db/schema/aiActionProposals.js";
import { businesses } from "../../db/schema/businesses.js";
import { customers } from "../../db/schema/customers.js";
import { db } from "../../db/schema/index.js";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import { locations } from "../../db/schema/locations.js";
import { products } from "../../db/schema/products.js";
import { productVariants as variants } from "../../db/schema/productVariants.js";
import { suppliers } from "../../db/schema/suppliers.js";
import { hasPermission } from "../../middleware/permissions.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { decimalToMinor, formatMinor } from "../../utils/money.js";
import { requireEnabledTransferLane } from "../stockTransfers/transferLane.service.js";
import type { AssistantAccess } from "./aiAccess.js";

const id = z.int().min(1).max(2_147_483_647);
const quantity = z.number().positive().max(1_000_000).refine((units) => Math.round(units * 1_000) / 1_000 === units);
const money = z.string().regex(/^\d{1,9}(?:\.\d{1,2})?$/).transform((value) => formatMinor(decimalToMinor(value)));
const location = { locationId: id };
const payloadSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("purchase"), ...location, supplierId: id, variantId: id, quantity, unitCost: money }),
  z.strictObject({ kind: z.literal("transfer"), ...location, destinationId: id, variantId: id, quantity }),
  z.strictObject({ kind: z.literal("price"), ...location, variantId: id, proposedPrice: money }),
  z.strictObject({ kind: z.literal("communication"), ...location, recipientType: z.enum(["supplier", "customer"]), recipientId: id,
    message: z.string().trim().min(1).max(2_000) }),
]);
export const draftPreviewInput = z.strictObject({ requestId: z.uuid(), payload: payloadSchema });
export const draftConfirmInput = z.strictObject({ digest: z.string().regex(/^[a-f0-9]{64}$/), confirm: z.literal(true) });
type Payload = z.output<typeof payloadSchema>;
export const draftKindSchema = z.enum(["purchase", "transfer", "price", "communication"]);
export function findDraftKind(question: string): z.output<typeof draftKindSchema> | undefined {
  const match = /^(?:prepare|create) (?:a )?draft (purchase|stock transfer|price change|communication)(?: proposal| message| order)?[?.]?$/i.exec(question.trim());
  if (!match) return undefined;
  const names = { purchase: "purchase", "stock transfer": "transfer", "price change": "price", communication: "communication" } as const;
  return names[match[1]!.toLowerCase() as keyof typeof names];
}
const basePermissions = { purchase: ["purchases.view", "purchases.create"], transfer: ["inventory.transfer"],
  price: ["pricing.view", "pricing.product.manage"] } as const;
const ownerFilter = (access: AssistantAccess) => and(eq(proposals.businessId, access.businessId), eq(proposals.actorUserId, access.actorUserId));
const stale = () => new ConflictError("Draft details changed or the preview expired. Create a new preview.");
const unavailable = () => new NotFoundError("The selected draft record is unavailable.");

function requiredPermissions(payload: Payload): readonly string[] {
  return payload.kind !== "communication" ? basePermissions[payload.kind] : payload.recipientType === "supplier"
    ? ["purchases.view", "purchases.communicate"] : ["customers.view", "comms.manage"];
}

function authorize(access: AssistantAccess, payload: Payload) {
  const locations = payload.kind === "transfer" ? [payload.locationId, payload.destinationId] : [payload.locationId];
  if (!locations.every((id) => access.locationIds.includes(id)) ||
    !requiredPermissions(payload).every((permission) => hasPermission(access.permissions, permission))) {
    throw new ForbiddenError("Draft permissions or location access are missing.");
  }
  return locations;
}

async function supplier(tx: Tx, businessId: number, supplierId: number) {
  const [row] = await tx.select({ name: suppliers.name, status: suppliers.status, email: suppliers.email, phone: suppliers.phone,
    whatsapp: suppliers.whatsappNumber, minimum: suppliers.minimumOrderValue, settingsEnabled: suppliers.orderSettingsEnabled })
    .from(suppliers).where(and(eq(suppliers.businessId, businessId), eq(suppliers.id, supplierId))).for("share");
  if (!row || row.status !== "active") throw unavailable();
  return row;
}

async function snapshot(tx: Tx, access: AssistantAccess, payload: Payload) {
  const locationIds = authorize(access, payload);
  const businessId = access.businessId;
  if (new Set(locationIds).size !== locationIds.length) throw new BadRequestError("Select distinct locations.");
  const branches = await tx.select({ id: locations.id, name: locations.name }).from(locations)
    .where(and(eq(locations.businessId, businessId), eq(locations.status, "active"), inArray(locations.id, locationIds))).orderBy(locations.id).for("share");
  if (branches.length !== locationIds.length) throw unavailable();
  const [business] = await tx.select({ name: businesses.name, currency: businesses.currency }).from(businesses).where(eq(businesses.id, businessId));
  if (!business) throw unavailable();
  const scope = { business, locations: branches, permissions: requiredPermissions(payload) };
  if (payload.kind === "communication") {
    if (payload.recipientType === "supplier") {
      const row = await supplier(tx, businessId, payload.recipientId);
      return { display: { ...scope, recipient: row.name }, fingerprint: sha256OfJson([row.email, row.phone, row.whatsapp]) };
    }
    const [row] = await tx.select({ name: customers.name, email: customers.email, phone: customers.phone, optOut: customers.transactionalOptOut })
      .from(customers).where(and(eq(customers.businessId, businessId), eq(customers.id, payload.recipientId))).for("share");
    if (!row) throw unavailable();
    if (row.optOut) throw new ConflictError("The customer has opted out of transactional communications.");
    return { display: { ...scope, recipient: row.name }, fingerprint: sha256OfJson([row.email, row.phone, row.optOut]) };
  }
  const [variant] = await tx.select({ name: products.name, sku: variants.sku, weighted: variants.soldByWeight,
    price: variants.sellingPrice, floor: variants.minSellingPrice }).from(variants)
    .innerJoin(products, and(eq(products.id, variants.productId), eq(products.businessId, businessId)))
    .where(and(eq(variants.businessId, businessId), eq(variants.id, payload.variantId), eq(variants.status, "active"), eq(products.status, "active")))
    .for("share");
  if (!variant) throw unavailable();
  const item = { ...scope, product: variant.name, sku: variant.sku };
  if (payload.kind !== "price" && !variant.weighted && !Number.isInteger(payload.quantity)) throw new BadRequestError("This variant requires whole units.");
  if (payload.kind === "purchase") {
    const row = await supplier(tx, businessId, payload.supplierId);
    const subtotal = formatMinor((decimalToMinor(payload.unitCost) * BigInt(Math.round(payload.quantity * 1000)) + 500n) / 1000n);
    const minimum = row.settingsEnabled ? row.minimum : null;
    return { display: { ...item, supplier: row.name, subtotal, minimumOrder: minimum,
      belowMinimum: minimum !== null && decimalToMinor(subtotal) < decimalToMinor(String(minimum)) }, fingerprint: null };
  }
  if (payload.kind === "price") {
    const floor = variant.floor === null ? null : formatMinor(decimalToMinor(String(variant.floor)));
    if (floor !== null && decimalToMinor(payload.proposedPrice) < decimalToMinor(floor)) throw new BadRequestError("The proposal is below the variant’s minimum price.");
    return { display: { ...item, currentPrice: formatMinor(decimalToMinor(String(variant.price))), minimumPrice: floor }, fingerprint: null };
  }
  const lane = await requireEnabledTransferLane(tx, businessId, payload.locationId, payload.destinationId);
  const [stock] = await tx.select({ quantity: inventoryStock.quantity, reserved: inventoryStock.reservedQuantity }).from(inventoryStock)
    .where(and(eq(inventoryStock.businessId, businessId), eq(inventoryStock.locationId, payload.locationId), eq(inventoryStock.variantId, payload.variantId))).for("share");
  const free = Math.max(0, (stock?.quantity ?? 0) - (stock?.reserved ?? 0));
  if (!Number.isFinite(free) || payload.quantity > free) throw new ConflictError("The source does not have enough available stock.");
  return { display: { ...item, sourceAvailableUnits: free }, fingerprint: sha256OfJson(lane ?? null) };
}

function response(row: typeof proposals.$inferSelect) {
  const evidence = row.snapshot as { display: object };
  return { id: row.id, payload: payloadSchema.parse(row.payload), evidence: evidence.display, digest: row.digest,
    expiresAt: row.expiresAt, confirmedAt: row.confirmedAt };
}

export async function previewDraft(access: AssistantAccess, { requestId, payload }: z.output<typeof draftPreviewInput>) {
  authorize(access, payload);
  return db.transaction(async (tx) => {
    const detail = await snapshot(tx, access, payload);
    const digest = sha256OfJson({ requestId, actor: access.actorUserId, business: access.businessId, payload, detail });
    const [created] = await tx.insert(proposals).values({ id: requestId, businessId: access.businessId, actorUserId: access.actorUserId,
      payload, snapshot: detail, digest, expiresAt: new Date(Date.now() + 10 * 60_000) }).onConflictDoNothing().returning();
    if (created) return response(created);
    const [existing] = await tx.select().from(proposals).where(and(ownerFilter(access), eq(proposals.id, requestId)));
    if (!existing || existing.digest !== digest || (!existing.confirmedAt && existing.expiresAt <= new Date())) throw stale();
    return response(existing);
  });
}

export async function confirmDraft(access: AssistantAccess, id: string, digest: string) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(proposals).where(and(ownerFilter(access), eq(proposals.id, id))).for("update");
    if (!row) throw unavailable();
    const payload = payloadSchema.parse(row.payload);
    authorize(access, payload);
    if (row.digest !== digest) throw stale();
    if (row.confirmedAt) return response(row);
    if (row.expiresAt <= new Date()) throw stale();
    const detail = await snapshot(tx, access, payload);
    if (sha256OfJson({ requestId: id, actor: access.actorUserId, business: access.businessId, payload, detail }) !== digest) throw stale();
    const [saved] = await tx.update(proposals).set({ confirmedAt: sql`statement_timestamp()` }).where(and(eq(proposals.id, id),
      sql`${proposals.expiresAt} > statement_timestamp()`)).returning();
    if (!saved) throw stale();
    await recordAuditInTx(tx, { businessId: access.businessId, actorUserId: access.actorUserId, locationId: payload.locationId,
      action: "ai.draft.confirm", entityType: "assistant_proposal", metadata: { proposalId: id, kind: payload.kind } });
    return response(saved);
  });
}

export async function listDrafts(access: AssistantAccess) {
  const rows = await db.select().from(proposals).where(and(ownerFilter(access), sql`${proposals.confirmedAt} IS NOT NULL`))
    .orderBy(desc(proposals.confirmedAt), desc(proposals.id)).limit(20);
  return rows.flatMap((row) => {
    try { authorize(access, payloadSchema.parse(row.payload)); return [response(row)]; }
    catch (error) { if (error instanceof ForbiddenError) return []; throw error; }
  });
}

export async function expireDraftPreviews() {
  await db.delete(proposals).where(and(isNull(proposals.confirmedAt), sql`${proposals.expiresAt} < statement_timestamp() - interval '1 day'`));
}
