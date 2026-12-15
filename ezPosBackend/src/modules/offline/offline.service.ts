import { browserQuoteSchema } from "../../sync/acceptedSale.js";
import { env } from "../../config/env.js";
import { captureCustomer } from "../../sync/capture.js";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { posSettings } from "../../db/schema/posSettings.js";
import { offlineAllocations, syncConflicts } from "../../db/schema/offline.js";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import { readEligibleStock } from "../inventory/batchAvailability.js";
import { nonBrowserReservations } from "../sales/posCardStockHolds.js";
import { products } from "../../db/schema/products.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { customers } from "../../db/schema/customers.js";
import { sales } from "../../db/schema/sales.js";
import { businessMemberships } from "../../db/schema/businessMemberships.js";
import { roles } from "../../db/schema/roles.js";
import { userRoles } from "../../db/schema/userRoles.js";
import { rolePermissions } from "../../db/schema/rolePermissions.js";
import { permissions } from "../../db/schema/permissions.js";
import { WILDCARD_PERMISSION } from "../../rbac/permissions.js";
import {
  registerSessions,
  registerTransactions,
  registers,
} from "../../db/schema/registers.js";
import { posTerminals } from "../../db/schema/posTerminals.js";
import {
  BadRequestError,
  ConflictError,
  ExpiredBatchError,
  NotFoundError,
} from "../../utils/handleError.js";
import { recordAudit, recordAuditInTx } from "../../services/audit.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { isApprovalRequired } from "../../services/managerApproval.js";
import {
  createSalePayloadSchema,
  type CreateSalePayload,
} from "../sales/schemas/sales.schema.js";
import * as salesService from "../sales/sales.service.js";
import { resolveUomContext } from "../uom/uom.service.js";
import * as cashRegistersService from "../cashRegisters/cashRegisters.service.js";
import { roundMoney } from "../../utils/roundMoney.js";

/**
 * Offline terminal support (Phase 3). A BOUND TERMINAL (requireTerminalContext)
 * with a live user session may:
 *  - ask for its offline grant: policies + this terminal's stock allocations;
 *  - refresh allocations for the variants it intends to sell offline;
 *  - sync offline ops (sale / customer / drawer / return) — idempotent by
 *    client-generated keys, with unsafe-to-auto-apply outcomes recorded as
 *    sync_conflicts for manager review instead of silent drops or overwrites.
 *
 * Inventory allocation model: an allowance is a SERVER-side ledger row
 * (offline_allocations). Two disconnected terminals can never draw on the
 * same units: each sees only stock minus every OTHER terminal's active
 * allowance. Serial-tracked products are always blocked offline.
 */

export interface OfflinePolicies {
  offlineAllocationTtlHours: number;
  offlineRefundCap: number | null;
}

export async function getPolicies(businessId: number): Promise<OfflinePolicies> {
  const [settings] = await db
    .select({
      offlineAllocationTtlHours: posSettings.offlineAllocationTtlHours,
      offlineRefundCap: posSettings.offlineRefundCap,
    })
    .from(posSettings)
    .where(eq(posSettings.businessId, businessId));
  return {
    offlineAllocationTtlHours: settings?.offlineAllocationTtlHours ?? 24,
    offlineRefundCap:
      settings?.offlineRefundCap === null || settings?.offlineRefundCap === undefined
        ? null
        : Number(settings.offlineRefundCap),
  };
}

export interface AllocationView {
  variantId: number;
  storeHeld?: boolean;
  allocatedQty: number;
  consumedQty: number;
  remainingQty: number;
  policy: "allocated" | "blocked" | "open";
  expiresAt: string;
}

async function activeAllocations(
  businessId: number,
  terminalId: number,
  locationId: number,
  requested?: number[],
): Promise<AllocationView[]> {
  // Timers expire permission to sell, never the hold on outstanding units.
  const rows = await db
    .select({
      variantId: offlineAllocations.variantId,
      allocatedQty: offlineAllocations.allocatedQty,
      consumedQty: offlineAllocations.consumedQty,
      policy: products.offlinePolicy,
      expiresAt: offlineAllocations.expiresAt,
    })
    .from(offlineAllocations)
    .innerJoin(
      productVariants,
      eq(productVariants.id, offlineAllocations.variantId),
    )
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(
      and(
        eq(offlineAllocations.businessId, businessId),
        eq(offlineAllocations.terminalId, terminalId),
        eq(offlineAllocations.locationId, locationId),
        requested ? inArray(offlineAllocations.variantId, requested) : undefined,
        eq(offlineAllocations.status, "active"),
        sql`${offlineAllocations.expiresAt} > clock_timestamp()`,
      ),
    );
  return rows.map((row) => ({
    variantId: row.variantId,
    ...(env.syncEnabled ? {storeHeld:true} : {}),
    allocatedQty: row.allocatedQty,
    consumedQty: row.consumedQty,
    remainingQty: Math.max(0, Math.round((row.allocatedQty - row.consumedQty) * 1000) / 1000),
    policy: row.policy as AllocationView["policy"],
    expiresAt: row.expiresAt.toISOString(),
  }));
}

export async function getOfflineSession(
  businessId: number,
  locationId: number,
  terminalId: number,
) {
  const [policies, allocations] = await Promise.all([
    getPolicies(businessId),
    activeAllocations(businessId, terminalId, locationId),
  ]);
  return { policies, allocations, serverTime: new Date().toISOString() };
}

/**
 * (Re)grants allowances for the requested variants. allowance =
 * stock − reserved − Σ(other terminals' active allowances), floored at 0 —
 * two disconnected terminals can therefore never draw on the same units.
 * Serial-tracked and policy='blocked' variants receive NO allocation.
 */
export async function grantAllocations(
  businessId: number,
  locationId: number,
  terminalId: number,
  variantIds: number[],
  requestedOnly = false,
): Promise<AllocationView[]> {
  if (variantIds.length === 0) return activeAllocations(businessId, terminalId, locationId);
  const uniqueIds = [...new Set(variantIds)].filter((id) => Number.isInteger(id) && id > 0);
  if (uniqueIds.length === 0) return activeAllocations(businessId, terminalId, locationId);

  const policies = await getPolicies(businessId);
  const ttlMs = Math.max(1, policies.offlineAllocationTtlHours) * 3600_000;
  const expiresAt = new Date(Date.now() + ttlMs);

  await db.transaction(async (tx) => {
    if (env.syncEnabled) await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(244,1)`);
    await tx.select({ id: inventoryStock.id }).from(inventoryStock).where(and(
      eq(inventoryStock.businessId, businessId), eq(inventoryStock.locationId, locationId),
      inArray(inventoryStock.variantId, uniqueIds),
    )).orderBy(asc(inventoryStock.id)).for("update");
    if (env.syncEnabled) {
      const result = await tx.execute(sql`SELECT least(valid_until,verified_at+interval '24 hours') AS until_at
        FROM store_runtime WHERE singleton AND NOT recovery AND business_id=${businessId} AND location_id=${locationId}
        AND verified_at>clock_timestamp()-interval '24 hours' AND valid_until>clock_timestamp() FOR SHARE`);
      if (!result.rowCount) throw new ConflictError("Reconnect the store before preparing offline stock.");
      expiresAt.setTime(Math.min(expiresAt.getTime(), new Date(String(result.rows[0]!.until_at)).getTime()));
    }

    // Keep the locked stock lookup separate. A new location with stale
    // statistics can otherwise rescan its entire stock for every variant.
    const stock = await tx.select({
      variantId: inventoryStock.variantId,
      quantity: inventoryStock.quantity,
      reservedQuantity: nonBrowserReservations,
    }).from(inventoryStock).where(and(
      eq(inventoryStock.businessId, businessId),
      eq(inventoryStock.locationId, locationId),
      inArray(inventoryStock.variantId, uniqueIds),
    ));
    const eligible = await readEligibleStock(tx,businessId,locationId,uniqueIds,false);
    const byVariant = new Map(stock.map(row => [row.variantId, row]));
    const rows = await tx
      .select({
        variantId: productVariants.id,
        trackingType: products.trackingType,
        soldByWeight: productVariants.soldByWeight,
        policy: products.offlinePolicy,
        othersAllowance: sql<number>`COALESCE((
          SELECT SUM(GREATEST(oa.allocated_qty - oa.consumed_qty, 0)) FROM offline_allocations oa
          WHERE oa.business_id = ${businessId}
            AND oa.location_id = ${locationId}
            AND oa.variant_id = ${productVariants.id}
            AND oa.status = 'active'
            AND oa.terminal_id <> ${terminalId}
        ), 0)`,
      })
      .from(productVariants)
      .innerJoin(products, eq(products.id, productVariants.productId))
      .where(
        and(
          eq(productVariants.businessId, businessId),
          inArray(productVariants.id, uniqueIds),
        ),
      );

    // Preserve the stock lock and the partial unique constraint. Issue one
    // statement per page, instead of a round trip per SKU inside the lock.

    const grants = [];
    for (const row of rows) {
      if (row.trackingType === "serial" || row.policy === "blocked" ||
          ((env.syncEnabled || requestedOnly) && row.trackingType==="batch")) continue;
      const scale = row.soldByWeight ? 1000 : 1;
      const balance = byVariant.get(row.variantId);
      const available = Math.min(Number(balance?.quantity ?? 0),eligible.get(row.variantId) ?? Infinity)
        - Number(balance?.reservedQuantity ?? 0) - Number(row.othersAllowance ?? 0);
      // Background browser preparation must leave units for connected tills.
      const share = requestedOnly ? 0.25 : 1;
      const allowance = Math.max(0, Math.floor(available * scale * share + 1e-8) / scale);
      grants.push(sql`(${businessId}, ${locationId}, ${terminalId}, ${row.variantId}, ${allowance}, 'active', ${expiresAt.toISOString()}::timestamptz)`);
    }
    if (grants.length) {
      await tx.execute(sql`INSERT INTO offline_allocations
        (business_id, location_id, terminal_id, variant_id, allocated_qty, status, expires_at)
        VALUES ${sql.join(grants, sql`, `)}
        ON CONFLICT (terminal_id, variant_id) WHERE status = 'active'
        DO UPDATE SET allocated_qty = greatest(offline_allocations.allocated_qty, EXCLUDED.allocated_qty + offline_allocations.consumed_qty),
                      location_id = EXCLUDED.location_id,
                      expires_at = EXCLUDED.expires_at,
                      updated_at = now() WHERE offline_allocations.location_id=EXCLUDED.location_id`);
    }
  });

  recordAudit({
    businessId,
    actorUserId: null,
    action: "offline.allocations_granted",
    entityType: "pos_terminal",
    entityId: terminalId,
    metadata: { variantCount: uniqueIds.length, ttlHours: policies.offlineAllocationTtlHours },
  });
  return activeAllocations(businessId, terminalId, locationId, requestedOnly ? uniqueIds : undefined);
}

// ---------------------------------------------------------------------------
// Op application
// ---------------------------------------------------------------------------

export interface OfflineOp {
  opId: string;
  type: "sale.create" | "customer.create" | "drawer.open" | "drawer.movement" | "drawer.close" | "return.create";
  recordedAt?: string;
  payload: unknown;
}

export interface OfflineOpResult {
  opId: string;
  status: "applied" | "duplicate" | "failed";
  invoiceNumber?:string;
  saleId?: number;
  customerId?: number;
  sessionId?: number;
  conflictId?: number;
  conflictMessage?: string;
  error?: string;
}

interface OfflineContext {
  businessId: number;
  locationId: number;
  terminalId: number;
  terminalName: string;
  userId: number;
  /** True when the syncing user holds the wildcard (owner) permission. */
  callerIsOwner: boolean;
  /**
   * K3-001: effective permission set for the syncing user, snapshotted ONCE
   * per sync batch. Every op is permission-gated against it — the sync
   * route deliberately has no per-route requirePermission (ops are
   * heterogeneous), so the gates live here.
   */
  permissions?: Set<string>;
}

/** K3-001: op-level permission check against the batch snapshot (fail closed). */
function holdsPermission(ctx: OfflineContext, permission: string): boolean {
  const granted = ctx.permissions;
  if (!granted) return false;
  return granted.has(WILDCARD_PERMISSION) || granted.has(permission);
}

/** Uniform K3-001 rejection for a permission-gated offline op. */
function permissionDenied(opId: string, permission: string): OfflineOpResult {
  return {
    opId,
    status: "failed",
    error: `Offline replay requires the ${permission} permission.`,
  };
}

export async function applyOfflineOps(
  rawCtx: OfflineContext,
  ops: OfflineOp[],
): Promise<OfflineOpResult[]> {
  const results: OfflineOpResult[] = [];
  const ctx: OfflineContext = {
    ...rawCtx,
    permissions: await loadEffectivePermissions(
      rawCtx.businessId,
      rawCtx.userId,
    ).catch(() => new Set<string>()),
  };
  for (const op of ops) {
    try {
      switch (op.type) {
        case "sale.create":
          results.push(await applySaleOp(ctx, op));
          break;
        case "customer.create":
          results.push(await applyCustomerOp(ctx, op));
          break;
        case "drawer.open":
          results.push(await applyDrawerOpenOp(ctx, op));
          break;
        case "drawer.movement":
          results.push(await applyDrawerMovementOp(ctx, op));
          break;
        case "drawer.close":
          results.push(await applyDrawerCloseOp(ctx, op));
          break;
        case "return.create":
          results.push(await applyReturnOp(ctx, op));
          break;
        default:
          results.push({
            opId: op.opId,
            status: "failed",
            error: `Unknown op type: ${String((op as { type?: string }).type)}`,
          });
      }
    } catch (err) {
      results.push({
        opId: op.opId,
        status: "failed",
        error: err instanceof Error ? err.message : "Op application failed.",
      });
    }
  }
  return results;
}

async function createConflict(
  ctx: OfflineContext,
  opId: string,
  opType: string,
  reason: string,
  message: string,
  payload: unknown,
): Promise<number> {
  const [row] = await db
    .insert(syncConflicts)
    .values({
      businessId: ctx.businessId,
      terminalId: ctx.terminalId,
      opId,
      opType,
      reason,
      message,
      payload: (payload ?? {}) as Record<string, unknown>,
    })
    .returning({ id: syncConflicts.id });
  return row!.id;
}

/**
 * U1: a sale line's quantity in BASE units. Cart quantities are ENTERED
 * packaging units ("2 Box"); the allocation ledger and stock both speak
 * base — consuming entered units let a pack-selling terminal oversell its
 * allowance ~factor×. History replay uses requireActive:false so a
 * deactivated packaging unit still converts honestly.
 */
async function offlineLineBaseQty(
  ctx: OfflineContext,
  item: { variantId: number; quantity: number; uomConversionId?: number | null | undefined },
  eligibility: Map<number, { productId: number }>,
): Promise<number> {
  if (item.uomConversionId == null) return item.quantity;
  const line = eligibility.get(item.variantId);
  if (!line) return item.quantity;
  const uom = await resolveUomContext(
    db,
    ctx.businessId,
    line.productId,
    item.variantId,
    item.uomConversionId,
    { requireActive: false },
  );
  return roundMoney(item.quantity * uom.factor);
}

/** Per-variant offline eligibility for a sale's lines. */
async function lineEligibility(
  businessId: number,
  variantIds: number[],
): Promise<Map<number, { policy: string; trackingType: string; productId: number }>> {
  const rows = await db
    .select({
      variantId: productVariants.id,
      productId: productVariants.productId,
      policy: products.offlinePolicy,
      trackingType: products.trackingType,
    })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(
      and(eq(productVariants.businessId, businessId), inArray(productVariants.id, variantIds)),
    );
  return new Map(
    rows.map((r) => [
      r.variantId,
      { policy: r.policy, trackingType: r.trackingType ?? "none", productId: r.productId },
    ]),
  );
}

/**
 * A3-006: effective permission set for a syncing user, derived the same way
 * requireBusinessContext does (owner → wildcard; otherwise the union of the
 * membership role and every user_roles assignment). Read fresh per op batch
 * so revocations apply at sync time.
 */
async function loadEffectivePermissions(
  businessId: number,
  userId: number,
): Promise<Set<string>> {
  const [membership] = await db
    .select({ roleId: businessMemberships.roleId, roleSlug: roles.slug })
    .from(businessMemberships)
    .innerJoin(roles, eq(roles.id, businessMemberships.roleId))
    .where(
      and(
        eq(businessMemberships.userId, userId),
        eq(businessMemberships.businessId, businessId),
        eq(businessMemberships.status, "active"),
      ),
    );
  if (!membership) return new Set();
  if (membership.roleSlug === "owner") {
    return new Set([WILDCARD_PERMISSION]);
  }
  const assignments = await db
    .select({ roleId: userRoles.roleId })
    .from(userRoles)
    .where(and(eq(userRoles.userId, userId), eq(userRoles.businessId, businessId)));
  const roleIds = [
    ...new Set(assignments.map((a) => a.roleId).concat(membership.roleId)),
  ];
  if (roleIds.length === 0) return new Set();
  const rows = await db
    .selectDistinct({ key: permissions.key })
    .from(rolePermissions)
    .innerJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
    .where(inArray(rolePermissions.roleId, roleIds));
  return new Set(rows.map((row) => row.key));
}

async function applySaleOp(ctx: OfflineContext, op: OfflineOp): Promise<OfflineOpResult> {
  const payload = op.payload as { sale?: CreateSalePayload };
  // Back-compat: outboxes recorded before the browser client adopted the
  // wrapped contract hold the bare CreateSalePayload — accept both shapes.
  const salePayload = payload?.sale ?? payload;
  if (!salePayload) throw new BadRequestError("sale.create requires a sale payload.");
  const quote=browserQuoteSchema.optional().safeParse((salePayload as {browserQuote?:unknown}).browserQuote);
  if (!quote.success) throw new BadRequestError("Check the original browser receipt details.");
  const parsed = createSalePayloadSchema.safeParse(salePayload);
  if (!parsed.success) {
    throw new BadRequestError(`Invalid sale payload: ${JSON.stringify(parsed.error.flatten())}`);
  }
  const sale = parsed.data;
  // Previous browser versions can still drain their original credit operations.
  // New cash receipts always carry the amount shown before disconnection.
  if (quote.data && sale.payments.some(payment=>payment.method!=="cash")) {
    throw new ConflictError("Reconnect to cloud checkout for credit or electronic payments.");
  }
  if (sale.delivery?.quotedFee !== undefined) {
    if (sale.delivery.zoneId === undefined) {
      throw new BadRequestError("A quoted delivery fee requires a delivery zone.");
    }
    if (sale.payments.some(({ method }) => method !== "cash" && method !== "due")) {
      throw new BadRequestError("Offline delivery checkout supports cash and due payments.");
    }
    sale.idempotencyKey ??= op.opId;
  }

  // A3-006/K3-001: the online path gates sale creation AND discounts /
  // price overrides on permissions — replay must not become a bypass.
  // Checked against the batch permission snapshot (role changes take
  // effect on the NEXT batch, same freshness contract as the session).
  if (!holdsPermission(ctx, "pos.create_sale")) {
    return permissionDenied(op.opId, "pos.create_sale");
  }
  const hasDiscount =
    (sale.discount?.value ?? 0) > 0 ||
    sale.items.some((item) => (item.discount?.value ?? 0) > 0);
  const hasOverride = sale.items.some((item) => item.priceOverride != null);
  if (hasDiscount && !holdsPermission(ctx, "pos.apply_discount")) {
    return {
      opId: op.opId,
      status: "failed",
      error: "You do not have permission to apply discounts.",
    };
  }
  if (hasOverride && !holdsPermission(ctx, "pricing.price_override")) {
    return {
      opId: op.opId,
      status: "failed",
      error: "You do not have permission to override prices.",
    };
  }

  const eligibility = await lineEligibility(
    ctx.businessId,
    sale.items.map((item) => item.variantId),
  );
  for (const item of sale.items) {
    const line = eligibility.get(item.variantId);
    if (!line) throw new NotFoundError(`Variant ${item.variantId} not found.`);
    if (line.trackingType === "serial") {
      // Hard rule: the same serial must never sell on two terminals.
      throw new ConflictError(
        `Serial-tracked variant ${item.variantId} cannot be sold offline.`,
      );
    }
    if (line.policy === "blocked") {
      throw new ConflictError(
        `Variant ${item.variantId} is blocked from offline selling.`,
      );
    }
  }

  // The sale physically happened — it is never dropped at sync time.
  // Oversell surfaces as negative stock + a conflict record for review.
  // P3 Phase 2 (D10): an expired-batch selection that the live policy
  // rejects is an expired_batch_selected conflict — the op FAILS (the sale
  // is not applied: expired stock must never be sold silently, offline
  // included), with a manager-reviewable record.
  let result: Awaited<ReturnType<typeof salesService.createSale>>;
  try {
    result = await salesService.createSale(
      ctx.businessId,
      ctx.locationId,
      ctx.userId,
      sale,
      ctx.terminalId,
      { channel: "offline", allowNegativeStock: true, offlineOpId: op.opId, ...(quote.data && {browserQuote:quote.data}) },
    );
  } catch (err) {
    if(err instanceof ConflictError && (err.code==="ONLINE_STOCK_HELD" || err.code==="OFFLINE_STOCK_HELD")){
      const conflictId=await createConflict(ctx,op.opId,op.type,"allocation_exceeded",err.message,{salePayload:op.payload,reason:err.code});
      return {opId:op.opId,status:"failed",conflictId,error:err.message};
    }
    if (err instanceof ExpiredBatchError) {
      const conflictId = await createConflict(
        ctx,
        op.opId,
        op.type,
        "expired_batch_selected",
        err.message,
        { salePayload: op.payload },
      );
      return {
        opId: op.opId,
        status: "failed",
        conflictId,
        error: "Expired batch selected — the sale was not applied.",
      };
    }
    throw err;
  }

  const [reviewConflict] = await db
    .select({ conflictId: syncConflicts.id, conflictMessage: syncConflicts.message })
    .from(syncConflicts)
    .where(and(
      eq(syncConflicts.businessId, ctx.businessId),
      inArray(syncConflicts.reason, ["delivery_fee_mismatch", "pricing_margin_review", "allocation_exceeded"]),
      sql`${syncConflicts.payload}->>'saleId' = ${String(result.sale.id)}`,
    ))
    .orderBy(desc(syncConflicts.id))
    .limit(1);
  if ("replayed" in result) {
    return { ...reviewConflict, opId: op.opId, status: "applied", invoiceNumber:result.sale.invoiceNumber,saleId: result.sale.id };
  }

  // Batch ledger gaps (batches could not cover the sale) — the sale stands,
  // the gap is flagged for manager review. Negative stock gets its own
  // conflict below.
  let shortfallConflictId: number | undefined;
  const shortfalls = (result as { batchShortfalls?: { variantId: number; qty: number }[] })
    .batchShortfalls;
  if (shortfalls && shortfalls.length > 0) {
    shortfallConflictId = await createConflict(
      ctx,
      op.opId,
      op.type,
      "batch_shortfall",
      `Batch ledger could not cover the offline sale: ${shortfalls
        .map((s) => `variant ${s.variantId} short ${s.qty}`)
        .join("; ")}.`,
      { shortfalls },
    );
  }

  // Negative stock (oversell while offline) — the stock truth changed
  // against the sale's assumption: flag for review. U1: cart quantities are
  // ENTERED packaging units while stock/allocations speak BASE — convert
  // each line through the same UOM context the online engine uses.
  const soldVariants = new Map<number, number>();
  for (const item of sale.items) {
    const baseQty = await offlineLineBaseQty(ctx, item, eligibility);
    soldVariants.set(
      item.variantId,
      (soldVariants.get(item.variantId) ?? 0) + baseQty,
    );
  }
  for (const [variantId, qty] of soldVariants) {
    const [stockRow] = await db
      .select({ quantity: inventoryStock.quantity })
      .from(inventoryStock)
      .where(
        and(
          eq(inventoryStock.variantId, variantId),
          eq(inventoryStock.businessId, ctx.businessId),
          eq(inventoryStock.locationId, ctx.locationId),
        ),
      );
    if (stockRow && Number(stockRow.quantity) < 0) {
      await createConflict(
        ctx,
        op.opId,
        op.type,
        "negative_stock_open_mode",
        `Offline sale left variant ${variantId} at ${stockRow.quantity} base units at this location (sold ${qty}).`,
        { variantId, quantityAfter: Number(stockRow.quantity) },
      );
    }
  }

  if (reviewConflict || shortfallConflictId !== undefined) {
    return {
      opId: op.opId,
      status: "applied",
      invoiceNumber:result.sale.invoiceNumber,saleId: result.sale.id,
      ...(reviewConflict ?? { conflictId: shortfallConflictId! }),
    };
  }
  return { opId: op.opId, status: "applied", invoiceNumber:result.sale.invoiceNumber,saleId: result.sale.id };
}

async function applyCustomerOp(ctx: OfflineContext, op: OfflineOp): Promise<OfflineOpResult> {
  // K3-001: creation is customers.create online; replay must hold it too.
  if (!holdsPermission(ctx, "customers.create")) {
    return permissionDenied(op.opId, "customers.create");
  }
  const payload = op.payload as {
    clientUuid?: string;
    name?: string;
    phone?: string | null;
    email?: string | null;
    address?: string | null;
  };
  if (!payload?.clientUuid || !payload?.name) {
    throw new BadRequestError("customer.create requires clientUuid and name.");
  }
  const [existing] = await db
    .select({ id: customers.id })
    .from(customers)
    .where(
      and(
        eq(customers.businessId, ctx.businessId),
        eq(customers.clientUuid, payload.clientUuid),
      ),
    );
  if (existing) {
    return { opId: op.opId, status: "duplicate", customerId: existing.id };
  }
  const { name, clientUuid } = payload;
  return db.transaction(async tx => {
    const [created] = await tx.insert(customers).values({
      businessId: ctx.businessId, name, clientUuid,
      phone: payload.phone ?? null, email: payload.email ?? null, address: payload.address ?? null,
    }).returning({ id: customers.id });
    if (!created) throw new Error("Customer op insert returned no row.");
    if (env.syncEnabled) await captureCustomer(tx, created.id, ctx.userId, ctx.terminalId);
    return { opId: op.opId, status: "applied" as const, customerId: created.id };
  });
}

async function applyDrawerOpenOp(ctx: OfflineContext, op: OfflineOp): Promise<OfflineOpResult> {
  // K3-001/J3-001: opening a drawer is cash_register.open online — the DB
  // exclude constraint was the only guard, and the replay wrote no audit.
  if (!holdsPermission(ctx, "cash_register.open")) {
    return permissionDenied(op.opId, "cash_register.open");
  }
  const payload = op.payload as {
    clientSessionId?: string;
    registerId?: number;
    openingCash?: number;
    openedAt?: string;
  };
  if (!payload?.clientSessionId || !Number.isInteger(payload.registerId)) {
    throw new BadRequestError("drawer.open requires clientSessionId and registerId.");
  }
  const [existing] = await db
    .select({ id: registerSessions.id })
    .from(registerSessions)
    .where(eq(registerSessions.clientSessionId, payload.clientSessionId));
  if (existing) {
    return { opId: op.opId, status: "duplicate", sessionId: existing.id };
  }
  const [register] = await db
    .select({ id: registers.id })
    .from(registers)
    .where(
      and(
        eq(registers.id, payload.registerId!),
        eq(registers.businessId, ctx.businessId),
        eq(registers.locationId, ctx.locationId),
      ),
    );
  if (!register) throw new NotFoundError("Register not found at this location.");
  const openingCash = roundMoney(Number(payload.openingCash ?? 0));
  if (openingCash < 0) throw new BadRequestError("Opening cash cannot be negative.");
  // Offline/online reconciliation: the register may already have an OPEN
  // session that was opened online after this op was recorded (or by an
  // earlier replay path). The "one open session per register" guard makes a
  // second insert impossible, and previously the raw query error leaked to
  // the sync dialog, sticking every queued op behind it. The online session
  // is the system of record — adopt it instead of failing the op forever.
  // Same-user only: operating someone else's drawer would break the
  // session-ownership rule the movement ops enforce.
  const [openSession] = await db
    .select({ id: registerSessions.id, userId: registerSessions.userId })
    .from(registerSessions)
    .where(
      and(
        eq(registerSessions.businessId, ctx.businessId),
        eq(registerSessions.registerId, payload.registerId!),
        eq(registerSessions.status, "open"),
      ),
    )
    .limit(1);
  if (openSession) {
    if (openSession.userId !== ctx.userId && !ctx.callerIsOwner) {
      throw new ConflictError(
        "This register (or user) already has an open session on the server.",
      );
    }
    recordAudit({
      businessId: ctx.businessId,
      actorUserId: ctx.userId,
      action: "register.opened",
      entityType: "register_session",
      entityId: openSession.id,
      metadata: {
        registerId: payload.registerId,
        adoptedSessionId: openSession.id,
        offlineReplay: true,
      },
    });
    return { opId: op.opId, status: "applied", sessionId: openSession.id };
  }
  try {
    const [session] = await db
      .insert(registerSessions)
      .values({
        businessId: ctx.businessId,
        registerId: payload.registerId!,
        userId: ctx.userId,
        terminalId: ctx.terminalId,
        openingCash,
        clientSessionId: payload.clientSessionId,
        ...(payload.openedAt ? { openedAt: new Date(payload.openedAt) } : {}),
      })
      .returning({ id: registerSessions.id });
    if (!session) throw new Error("Session insert returned no row.");
    // K3-001: the online open audits (register.opened) — the replay must
    // leave the same trail.
    recordAudit({
      businessId: ctx.businessId,
      actorUserId: ctx.userId,
      action: "register.opened",
      entityType: "register_session",
      entityId: session.id,
      metadata: {
        registerId: payload.registerId,
        openingCash,
        offlineReplay: true,
      },
    });
    return { opId: op.opId, status: "applied", sessionId: session.id };
  } catch (err) {
    const pgCode = (err as { code?: string }).code;
    if (pgCode === "23P01" || pgCode === "23505") {
      // Exclude/unique guard: register or user already has an open session
      // (raced between the adoption lookup and this insert).
      throw new ConflictError(
        "This register (or user) already has an open session on the server.",
      );
    }
    throw err;
  }
}

async function findSessionByClientId(
  businessId: number,
  clientSessionId: string,
  locationId: number,
): Promise<{ id: number; userId: number; status: string } | null> {
  const [session] = await db
    .select({
      id: registerSessions.id,
      userId: registerSessions.userId,
      status: registerSessions.status,
    })
    .from(registerSessions)
    .innerJoin(registers, and(eq(registers.id, registerSessions.registerId), eq(registers.businessId, businessId)))
    .where(
      and(
        eq(registerSessions.businessId, businessId),
        eq(registerSessions.clientSessionId, clientSessionId),
        eq(registers.locationId, locationId),
      ),
    );
  return session ?? null;
}

async function applyDrawerMovementOp(ctx: OfflineContext, op: OfflineOp): Promise<OfflineOpResult> {
  // K3-001/J3-001: movements are cash_movement.create online, session-scoped
  // to their owner, and (G1-01) subject to the manager-approval policy —
  // the replay path skipped ALL three: any terminal-bound full-access user
  // could move cash out of any drawer at the location with zero checks.
  if (!holdsPermission(ctx, "cash_movement.create")) {
    return permissionDenied(op.opId, "cash_movement.create");
  }
  const payload = op.payload as {
    clientSessionId?: string;
    clientOpId?: string;
    type?: string;
    amount?: number;
    note?: string | null;
  };
  if (!payload?.clientSessionId || !payload?.clientOpId || !payload?.type) {
    throw new BadRequestError("drawer.movement requires clientSessionId, clientOpId and type.");
  }
  const [existing] = await db
    .select({ id: registerTransactions.id })
    .from(registerTransactions)
    .where(eq(registerTransactions.clientOpId, payload.clientOpId));
  if (existing) {
    return { opId: op.opId, status: "duplicate" };
  }
  const session = await findSessionByClientId(ctx.businessId, payload.clientSessionId, ctx.locationId);
  if (!session) throw new NotFoundError("Drawer session not found (open it first).");
  if (session.status !== "open") {
    throw new ConflictError("This drawer session is already closed.");
  }
  // Same ownership rule as assertSessionMayBeOperated online: the session
  // owner — or the owner account — may operate it.
  if (session.userId !== ctx.userId && !ctx.callerIsOwner) {
    return {
      opId: op.opId,
      status: "failed",
      error: "You can only operate your own register sessions.",
    };
  }
  const amount = roundMoney(Number(payload.amount ?? 0));
  if (!(amount > 0)) throw new BadRequestError("Amount must be greater than zero.");
  const MANUAL_TYPES = ["cash_in", "cash_out", "safe_deposit", "safe_withdrawal", "adjustment_in", "adjustment_out"] as const;
  if (!(MANUAL_TYPES as readonly string[]).includes(payload.type)) {
    throw new BadRequestError(`Unsupported offline movement type: ${payload.type}`);
  }
  // G1-01 policy, fail-closed: the offline UI never collects an approval
  // token, so when the business mandates approval for cash movements the
  // replay CANNOT satisfy it — the op fails (never silently applied).
  if (await isApprovalRequired(ctx.businessId, "cash_movement")) {
    return {
      opId: op.opId,
      status: "failed",
      error:
        "This business requires manager approval for cash movements — record this movement while online.",
    };
  }
  await db.insert(registerTransactions).values({
    businessId: ctx.businessId,
    sessionId: session.id,
    userId: ctx.userId,
    type: payload.type as (typeof MANUAL_TYPES)[number],
    amount,
    referenceType: "manual",
    clientOpId: payload.clientOpId,
    note: payload.note ?? null,
  });
  // K3-001: same audit trail as the online movement (cash.movement).
  recordAudit({
    businessId: ctx.businessId,
    actorUserId: ctx.userId,
    action: "cash.movement",
    entityType: "register_session",
    entityId: session.id,
    metadata: {
      movementType: payload.type,
      amount,
      isDrop: payload.type === "safe_deposit",
      note: payload.note ?? null,
      offlineReplay: true,
    },
  });
  return { opId: op.opId, status: "applied", sessionId: session.id };
}

async function applyDrawerCloseOp(ctx: OfflineContext, op: OfflineOp): Promise<OfflineOpResult> {
  // K3-001: closing is cash_register.close online; closeSession (shared
  // with the online path) enforces ownership + approval + its own audit.
  if (!holdsPermission(ctx, "cash_register.close")) {
    return permissionDenied(op.opId, "cash_register.close");
  }
  const payload = op.payload as {
    clientSessionId?: string;
    countedCash?: number;
    notes?: string | null;
  };
  if (!payload?.clientSessionId || payload?.countedCash === undefined) {
    throw new BadRequestError("drawer.close requires clientSessionId and countedCash.");
  }
  const session = await findSessionByClientId(ctx.businessId, payload.clientSessionId, ctx.locationId);
  if (!session) throw new NotFoundError("Drawer session not found.");
  if (session.status !== "open") {
    return { opId: op.opId, status: "duplicate", sessionId: session.id };
  }
  // The acting user closes; sessions of OTHER cashiers require the owner —
  // assertSessionMayBeOperated inside closeSession enforces the same rule
  // online and off.
  await cashRegistersService.closeSession(
    ctx.businessId,
    ctx.userId,
    ctx.callerIsOwner,
    session.id,
    roundMoney(Number(payload.countedCash)),
    payload.notes ?? undefined,
    { allowedLocationIds: [ctx.locationId] },
  );
  return { opId: op.opId, status: "applied", sessionId: session.id };
}

async function applyReturnOp(ctx: OfflineContext, op: OfflineOp): Promise<OfflineOpResult> {
  // K3-001: refunds are sales.return online (with a manager-approval
  // policy and the offline cap as the only brakes here) — the replay must
  // at least hold the permission.
  if (!holdsPermission(ctx, "sales.return")) {
    return permissionDenied(op.opId, "sales.return");
  }
  const payload = op.payload as {
    originalSaleId?: number;
    reason?: string;
    disposition?: string;
    notes?: string;
  };
  if (!Number.isInteger(payload?.originalSaleId)) {
    throw new BadRequestError("return.create requires originalSaleId.");
  }
  const policies = await getPolicies(ctx.businessId);
  if (policies.offlineRefundCap === null) {
    throw new ConflictError("Offline refunds are not enabled for this business.");
  }
  const [sale] = await db
    .select({ id: sales.id, finalTotal: sales.finalTotal })
    .from(sales)
    .where(
      and(eq(sales.id, payload.originalSaleId!), eq(sales.businessId, ctx.businessId), eq(sales.locationId, ctx.locationId)),
    );
  if (!sale) throw new NotFoundError("Original sale not found.");
  // The remaining refundable value is enforced server-side by applySaleRefund
  // (FOR UPDATE + already-refunded ceiling). The OFFLINE CAP uses the sale's
  // full value as the upper bound: above-cap offline refunds park as a
  // conflict for manager review — never silently applied, never lost.
  const saleValue = Number(sale.finalTotal ?? 0);
  if (saleValue > policies.offlineRefundCap) {
    const conflictId = await createConflict(
      ctx,
      op.opId,
      op.type,
      "refund_cap_exceeded",
      `Offline refund of ${saleValue.toFixed(2)} exceeds the business cap of ${policies.offlineRefundCap.toFixed(2)}.`,
      { originalSaleId: payload.originalSaleId },
    );
    return { opId: op.opId, status: "failed", conflictId, error: "Offline refund cap exceeded." };
  }
  try {
    await salesService.createMultipleRefunds(
      ctx.businessId,
      payload.originalSaleId!,
      {
        reason: (payload.reason as never) ?? "other",
        notes: payload.notes ?? "Created offline",
        disposition: (payload.disposition as never) ?? "restock",
        refundMethod: "cash",
      },
      ctx.userId,
      undefined,
      [ctx.locationId],
    );
    return { opId: op.opId, status: "applied" };
  } catch (err) {
    if (err instanceof ConflictError) {
      // Already refunded / nothing left — the replayed op's work is done.
      return { opId: op.opId, status: "duplicate" };
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Conflicts review
// ---------------------------------------------------------------------------

export async function listConflicts(businessId: number, limit = 100) {
  return db
    .select()
    .from(syncConflicts)
    .where(eq(syncConflicts.businessId, businessId))
    .orderBy(desc(syncConflicts.id))
    .limit(Math.min(Math.max(limit, 1), 200));
}

const deliveryFeeAmount = z.number().min(0).max(99_999_999.99).multipleOf(0.01);
const deliveryFeePending = "awaiting_fee_settlement";
export const conflictResolutionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("keep_original"), reason: z.string().trim().max(500).optional() }),
  z.object({
    action: z.literal("approve_adjustment"),
    approvedFee: deliveryFeeAmount,
    reason: z.string().trim().max(500).optional(),
  }),
  z.object({
    action: z.literal("settle_adjustment"),
    settlement: z.object({
      kind: z.enum(["none", "cash_refund", "cash_collection"]),
      amount: deliveryFeeAmount,
    }),
  }),
  z.object({ action: z.enum(["discard", "apply"]) }),
]);

const deliveryMismatchSchema = z.object({
  saleId: z.number().int().positive(),
  zoneId: z.number().int().positive(),
  recordedFee: z.number().nonnegative(),
  currentFee: z.number().nonnegative().nullable(),
  approval: z.object({
    approvedFee: deliveryFeeAmount,
    approvedBy: z.number().int().positive(),
    reason: z.string().nullable(),
  }).optional(),
});

export async function previewDeliveryFeeSettlement(businessId: number, conflictId: number, locationId: number, actorUserId: number) {
  return db.transaction(async (tx) => {
    const [conflict] = await tx.select().from(syncConflicts)
      .where(and(eq(syncConflicts.id, conflictId), eq(syncConflicts.businessId, businessId)));
    if (!conflict) throw new NotFoundError("Conflict not found.");
    const mismatch = deliveryMismatchSchema.safeParse(conflict.payload);
    if (conflict.status !== deliveryFeePending || !mismatch.success || !mismatch.data.approval) {
      throw new ConflictError("There is no approved delivery fee awaiting settlement.");
    }
    const { saleId, recordedFee, approval } = mismatch.data;
    const fee = await salesService.reviewOfflineDeliveryFeeInTx(tx, {
      businessId, locationId, saleId, recordedFee, actorUserId, terminalId: null,
      approvedFee: approval.approvedFee, previewOnly: true,
    });
    return fee.plan;
  });
}

export async function resolveConflict(
  businessId: number,
  conflictId: number,
  decision: z.infer<typeof conflictResolutionSchema>,
  resolvedBy: number,
  locationId: number,
  terminalId: number | null,
) {
  const result = await db.transaction(async (tx) => {
    const scope = and(eq(syncConflicts.id, conflictId), eq(syncConflicts.businessId, businessId));
    const [existing] = await tx.select().from(syncConflicts).where(scope).for("update");
    if (!existing) throw new NotFoundError("Conflict not found.");
    if (existing.status !== "open" && existing.status !== deliveryFeePending) throw new ConflictError("This conflict is already resolved.");

    const isFeeDecision = decision.action === "keep_original" || decision.action === "approve_adjustment" || decision.action === "settle_adjustment";
    if (isFeeDecision !== (existing.reason === "delivery_fee_mismatch")) {
      throw new BadRequestError(existing.reason === "delivery_fee_mismatch"
        ? "Choose Keep original fee or Approve adjustment."
        : "This conflict is not a delivery fee mismatch.");
    }
    const status = decision.action === "discard" || decision.action === "keep_original" ? "resolved_discarded" : "resolved_applied";
    if (!isFeeDecision) {
      await tx.update(syncConflicts).set({ status, resolvedBy, resolvedAt: new Date() }).where(scope);
      return { id: conflictId, status };
    }

    const mismatch = deliveryMismatchSchema.safeParse(existing.payload);
    if (!mismatch.success) throw new ConflictError("The original delivery fee details are incomplete.");
    const { saleId, zoneId, recordedFee, currentFee, approval } = mismatch.data;
    if (decision.action === "approve_adjustment" && existing.status === deliveryFeePending) {
      throw new ConflictError("This fee is already approved and awaiting settlement.");
    }
    if (decision.action === "settle_adjustment" && (existing.status !== deliveryFeePending || !approval)) {
      throw new ConflictError("Approve the delivery fee adjustment before settling it.");
    }
    const approvedFee = decision.action === "approve_adjustment" ? decision.approvedFee
      : decision.action === "settle_adjustment" ? approval?.approvedFee
      : undefined;
    const reason = (decision.action === "settle_adjustment" ? approval?.reason : decision.reason) || null;
    const fee = await salesService.reviewOfflineDeliveryFeeInTx(tx, {
      businessId, locationId, saleId, recordedFee, actorUserId: resolvedBy, terminalId,
      ...(approvedFee !== undefined && { approvedFee }),
      ...(decision.action === "settle_adjustment" && { settlement: decision.settlement }),
    });
    if (fee.pending && approvedFee !== undefined) {
      const savedApproval = { approvedFee, approvedBy: resolvedBy, reason };
      await tx.update(syncConflicts).set({
        status: deliveryFeePending, payload: { ...mismatch.data, approval: savedApproval },
      }).where(scope);
      await recordAuditInTx(tx, {
        businessId, actorUserId: resolvedBy, locationId: fee.locationId,
        action: "offline.delivery_fee.approved", entityType: "sale", entityId: saleId,
        metadata: { conflictId, zoneId, quotedFeeAtSync: currentFee, ...savedApproval, plan: fee.plan },
        beforeState: fee.before, afterState: fee.before,
      });
      return { id: conflictId, status: deliveryFeePending, saleId, approval: savedApproval };
    }
    const resolution = {
      decision: decision.action,
      approvedFee: fee.after.deliveryFee,
      reason,
      journalEntryId: fee.journalEntryId,
      ...(fee.paymentId !== undefined && { paymentId: fee.paymentId, settlement: fee.payment }),
    };
    await tx.update(syncConflicts).set({
      status, resolvedBy, resolvedAt: new Date(), payload: { ...mismatch.data, resolution },
    }).where(scope);
    await recordAuditInTx(tx, {
      businessId, actorUserId: resolvedBy, locationId: fee.locationId,
      action: "offline.delivery_fee.resolved", entityType: "sale", entityId: saleId,
      metadata: { conflictId, zoneId, quotedFeeAtSync: currentFee, ...resolution },
      beforeState: fee.before,
      afterState: fee.after,
    });
    return { id: conflictId, status, saleId, adjusted: decision.action !== "keep_original", resolution };
  });
  if (result.adjusted && result.saleId !== undefined) {
    publishRealtime(businessId, locationId, { kind: "order.updated", saleId: result.saleId });
  }
  return result;
}

/** Count of open conflicts — feeds the sync status card. */
export async function openConflictCount(businessId: number): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(syncConflicts)
    .where(
      and(eq(syncConflicts.businessId, businessId), inArray(syncConflicts.status, ["open", deliveryFeePending])),
    );
  return row?.count ?? 0;
}
