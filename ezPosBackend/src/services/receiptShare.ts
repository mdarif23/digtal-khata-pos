import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "../db/schema/index.js";
import { receiptShareTokens } from "../db/schema/receiptShare.js";
import { sales } from "../db/schema/sales.js";
import { getSaleReceipt } from "../modules/sales/sales.service.js";
import { BadRequestError, NotFoundError } from "../utils/handleError.js";
import { assertLocationInScope } from "../middleware/location.js";
import { recordAuditInTx, type DbLike } from "./audit.js";

/**
 * P3 Phase 4 (N1-10): receipt share links (D12). A merchant creates an
 * expiring link for a completed sale's receipt; the customer opens the URL
 * WITHOUT any account. Tokens are SHA-256 hashed (plaintext shown/copied
 * exactly once), expire, and are revocable — nothing is permanently public.
 * The public fetch returns the SAME receipt payload the POS renders, so the
 * public page reuses renderReceiptHtml — never a second receipt engine.
 */

const TTL_CHOICES = [24, 72, 168] as const;
export const DEFAULT_TTL_HOURS: (typeof TTL_CHOICES)[number] = 72;

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

async function getReceiptLocation(
  tx: DbLike,
  businessId: number,
  saleId: number,
  allowedLocationIds?: number[] | null,
) {
  const [sale] = await tx.select({ locationId: sales.locationId }).from(sales)
    .where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)));
  if (!sale) throw new NotFoundError("Sale not found.");
  assertLocationInScope(sale.locationId, allowedLocationIds);
  return sale.locationId;
}

export async function createReceiptShareLink(
  businessId: number,
  saleId: number,
  actorUserId: number | null,
  ttlHours: number | null,
  allowedLocationIds?: number[] | null,
): Promise<{ token: string; expiresAt: string; url: string }> {
  const ttl = ttlHours ?? DEFAULT_TTL_HOURS;
  if (!TTL_CHOICES.includes(ttl as (typeof TTL_CHOICES)[number])) {
    throw new BadRequestError("Link lifetime must be 24, 72 or 168 hours.");
  }
  const token = randomBytes(24).toString("hex");
  const expiresAt = new Date(Date.now() + ttl * 3600 * 1000);
  await db.transaction(async (tx) => {
    const locationId = await getReceiptLocation(tx, businessId, saleId, allowedLocationIds);
    await tx.insert(receiptShareTokens).values({
      businessId,
      saleId,
      tokenHash: hashToken(token),
      expiresAt,
      createdByUserId: actorUserId,
    });
    await recordAuditInTx(tx, {
      businessId, actorUserId, locationId, action: "sale.receipt_link_created",
      entityType: "sale", entityId: saleId, metadata: { ttlHours: ttl },
    });
  });
  return {
    token,
    expiresAt: expiresAt.toISOString(),
    url: `/receipt/t/${token}`,
  };
}

export async function revokeReceiptShareLink(
  businessId: number,
  saleId: number,
  tokenId: number | null,
  actorUserId: number | null = null,
  allowedLocationIds?: number[] | null,
): Promise<{ revoked: number }> {
  return db.transaction(async (tx) => {
    const locationId = await getReceiptLocation(tx, businessId, saleId, allowedLocationIds);
    const rows = await tx
      .update(receiptShareTokens)
      .set({ revokedAt: new Date() })
      .where(and(
        eq(receiptShareTokens.businessId, businessId),
        eq(receiptShareTokens.saleId, saleId),
        isNull(receiptShareTokens.revokedAt),
        tokenId === null ? undefined : eq(receiptShareTokens.id, tokenId),
      ))
      .returning({ id: receiptShareTokens.id });
    if (rows.length) {
      await recordAuditInTx(tx, {
        businessId, actorUserId, locationId, action: "sale.receipt_link_revoked",
        entityType: "sale", entityId: saleId, metadata: { revoked: rows.length },
      });
    }
    return { revoked: rows.length };
  });
}

export async function listReceiptShareLinks(
  businessId: number,
  saleId: number,
  allowedLocationIds?: number[] | null,
): Promise<
  { id: number; expiresAt: string; revokedAt: string | null; createdAt: string }[]
> {
  await getReceiptLocation(db, businessId, saleId, allowedLocationIds);
  const rows = await db
    .select({
      id: receiptShareTokens.id,
      expiresAt: receiptShareTokens.expiresAt,
      revokedAt: receiptShareTokens.revokedAt,
      createdAt: receiptShareTokens.createdAt,
    })
    .from(receiptShareTokens)
    .where(
      and(
        eq(receiptShareTokens.businessId, businessId),
        eq(receiptShareTokens.saleId, saleId),
      ),
    )
    .orderBy(desc(receiptShareTokens.id));
  return rows.map((r) => ({
    id: r.id,
    expiresAt: r.expiresAt.toISOString(),
    revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
    createdAt: r.createdAt.toISOString(),
  }));
}

/**
 * Public, unauthenticated fetch: resolves the hashed token to a live,
 * unrevoked, unexpired link and returns the same receipt payload the POS
 * renders (business branding rides along). A stale token is a 404 —
 * indistinguishable from never having existed.
 */
export async function getPublicReceiptByToken(token: string) {
  if (!/^[0-9a-f]{48}$/.test(token)) {
    throw new NotFoundError("Receipt link not found.");
  }
  const [link] = await db
    .select({
      id: receiptShareTokens.id,
      businessId: receiptShareTokens.businessId,
      saleId: receiptShareTokens.saleId,
      expiresAt: receiptShareTokens.expiresAt,
      revokedAt: receiptShareTokens.revokedAt,
    })
    .from(receiptShareTokens)
    .where(eq(receiptShareTokens.tokenHash, hashToken(token)))
    .limit(1);
  if (!link) throw new NotFoundError("Receipt link not found.");
  if (link.revokedAt !== null || link.expiresAt.getTime() < Date.now()) {
    throw new NotFoundError("This receipt link has expired or was revoked.");
  }
  // Q3-001: a voided sale's receipt must never be publicly readable —
  // void revokes the tokens, and this guard closes the window for a fetch
  // that raced the void (or a pre-12c legacy token).
  const [saleStatus] = await db
    .select({ status: sales.status })
    .from(sales)
    .where(
      and(eq(sales.id, link.saleId), eq(sales.businessId, link.businessId)),
    )
    .limit(1);
  if (!saleStatus || saleStatus.status !== "completed") {
    throw new NotFoundError("This receipt link has expired or was revoked.");
  }
  const receipt = await getSaleReceipt(link.businessId, link.saleId);
  return receipt;
}
