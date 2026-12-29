import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { saleInputV1 } from "@ezpos/contracts";
import { env } from "../../config/env.js";
import { db, pool } from "../../db/schema/index.js";
import { inventoryStock as stock } from "../../db/schema/inventoryStock.js";
import type { Tx } from "../../services/audit.js";
import {
  ConflictError,
  ForbiddenError,
  BadRequestError,
} from "../../utils/handleError.js";
import { getBomsForVariants } from "../bom/bom.service.js";
import { readEligibleStock } from "../inventory/batchAvailability.js";
import { freeStock } from "../inventory/stockAvailability.js";
import { totalReservedStockQuantity } from "../sales/posCardStockHolds.js";
import { randomUUID } from "node:crypto";
import { verifyDevice } from "./deviceSessions.js";
import { createSale, quoteSaleTotals, type ReservedPricing } from "../sales/sales.service.js";
import { binding, current, quote, till, hasOfflineSchema } from "./androidCheckout.js";

type Platform = "windows" | "android";
type Scope = Awaited<ReturnType<typeof till>>;
const item = z
  .object({
    variantId: z.number().int().positive().max(2147483647),
    quantity: z.number().int().min(1).max(99999),
  })
  .strict();
const reserveInput = z
  .object({
    key: z.uuid(),
    pricingVersion: z.literal(2).optional(),
    shiftId: z.number().int().positive().max(2147483647),
    items: z.array(item).min(1).max(50),
  })
  .strict();
type Ticket = z.infer<typeof reserveInput> & {
  issued: number;
  expires: number;
  poisha: number;
  vat: number;
  prices: string;
  frozen?: ReservedPricing;
  priceRef?: string;
  subtotal?: number;
  savings?: number;
  offers?: { name: string; amount: number }[];
  names: string[];
  business: string;
  scope: string;
};
function publicTicket({ frozen: _private, ...ticket }: Ticket, verified: number) {
  return { ...ticket, verified };
}

async function windowsTill(header: string | undefined, permissions: string[]) {
  const s = await verifyDevice(header);
  if (!env.windowsPilot || s.platform !== "windows" || !s.terminalId ||
      s.accessMode !== "full" ||
      !["cash_register.view", ...permissions].every(p => s.permissions.includes(p)))
    throw new ForbiddenError("Verify this Windows till and cashier permissions.");
  return { ...s, terminalId: s.terminalId };
}
async function authorized(
  platform: Platform,
  header: string | undefined,
  ...permissions: string[]
) {
  const s = platform === "windows" ? await windowsTill(header, permissions) : await till(header, ...permissions);
  if (!(await hasOfflineSchema()))
    throw new ForbiddenError("Reconnect to the original checkout server and check offline access.");
  return s;
}
const stockMismatch = () =>
  new ConflictError("Check the original installed stock allocation.");
async function lockStock(tx: Tx, s: Scope, ids: number[]) {
  return tx
    .select({
      id: stock.id,
      variant: stock.variantId,
      quantity: stock.quantity,
    })
    .from(stock)
    .where(
      and(
        eq(stock.businessId, s.businessId),
        eq(stock.locationId, s.locationId),
        inArray(stock.variantId, ids),
      ),
    )
    .orderBy(asc(stock.id))
    .for("update");
}

type Request = z.infer<typeof reserveInput>;
async function findGrant(tx: Tx, s: Scope, req: Request) {
  const previous = await tx.execute(
    sql`SELECT state,scope,basket FROM android_offline_grants WHERE op=${req.key} FOR UPDATE`,
  );
  if (!previous.rowCount) return null;
  const row = previous.rows[0]!,
    ticket = row.basket as Ticket;
  if (
    row.scope !== binding(s) ||
    row.state !== "ready" ||
    ticket.pricingVersion !== req.pricingVersion ||
    ticket.shiftId !== req.shiftId ||
    ticket.items.length !== req.items.length ||
    ticket.items.some(
      (i, n) =>
        i.variantId !== req.items[n]?.variantId ||
        i.quantity !== req.items[n]?.quantity,
    )
  )
    throw stockMismatch();
  return publicTicket(ticket, s.issuedAt);
}
async function lockDevice(tx: Tx, s: Scope) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${"android:" + s.installationId},10))`,
  );
}

// A retry after an unknown response may retrieve the original reservation,
// but it must never create a new one with changed prices or a new deadline.
export async function recover(header: string | undefined, input: unknown, platform: Platform = "android") {
  const req = reserveInput.parse(input);
  const s = await authorized(platform, header, "pos.create_sale", "products.view");
  return db.transaction(async (tx) => {
    await lockDevice(tx, s);
    const ticket = await findGrant(tx, s, req);
    if (ticket) return ticket;
    await tx.execute(sql`INSERT INTO android_offline_cancellations(op,scope)
      VALUES(${req.key},${binding(s)}) ON CONFLICT(op) DO NOTHING`);
    return { key: req.key, state: "cancelled", scope: binding(s) };
  });
}

async function priceReservation(s: Scope, req: Request) {
  if ((await current(s))?.id !== req.shiftId)
    throw new ConflictError("Open your shift first.");
  let frozen: ReservedPricing | undefined;
  const totals = await quoteSaleTotals(s.businessId, s.locationId,
    {items: req.items, customerId: null, cartDiscount: null, vatPercent: 0},
    false, undefined, true, snapshot => { frozen = snapshot; });
  if (!frozen || !totals.installedLines || totals.marginProtection.reviewKey)
    throw new BadRequestError("This basket needs connected review.");
  const applied = frozen.promotions.applied;
  if (applied.length) {
    const eligible = await pool.query(
      `SELECT id FROM pricing_promotions WHERE business_id=$1 AND id=ANY($2::int[])
       AND usage_limit IS NULL AND per_customer_limit IS NULL`,
      [s.businessId, applied.map(p => p.id)]);
    if (!env.nativePricing || eligible.rowCount !== applied.length)
      throw new BadRequestError("Complete this offer at the connected counter.");
  }
  return {
    total: totals.finalTotal, vat: totals.vat,
    lines: totals.installedLines,
    facts: {
      frozen, priceRef: randomUUID(), subtotal: Math.round(totals.itemsBase * 100),
      savings: Math.round((totals.itemsBase - totals.afterDiscount) * 100),
      offers: applied.map(p => ({ name: p.name, amount: Math.round(p.amount * 100) })),
    },
  };
}

// One slot authorizes exactly one pre-priced walk-in basket. The caller
// persists its UUID before requesting the slot. A lost response cannot add
// another reservation, and restoring a ticket cannot refill a consumed one.
export async function reserve(header: string | undefined, input: unknown, platform: Platform = "android") {
  if (!(platform === "windows" ? env.windowsOffline : env.androidOffline))
    throw new ForbiddenError("New disconnected grants are paused.");
  const req = reserveInput.parse(input);
  const s = await authorized(
    platform, header,
    "pos.create_sale",
    "products.view",
    "cash_register.open",
  );
  const { businessId: b, locationId: l, terminalId: t } = s;
  const ids = req.items.map((i) => i.variantId);
  if (new Set(ids).size !== ids.length)
    throw new BadRequestError("Combine duplicate variants.");
  if (platform === "windows" && !req.pricingVersion)
    throw new BadRequestError("Update the Windows app before reserving stock.");
  const priced = req.pricingVersion ? await priceReservation(s, req) : await quote(header, {
    shiftId: req.shiftId,
    customerId: null,
    items: req.items.map((i) => ({ ...i, uomConversionId: null })),
  });
  const poisha = Math.round(priced.total * 100);
  if (!Number.isSafeInteger(poisha) || poisha < 1 || poisha > 200000)
    throw new BadRequestError("Limit each basket to BDT 2,000.");
  return db.transaction(async (tx) => {
    // Lock both dimensions. Even two API processes cannot overbook a branch
    // or move an outstanding device budget across branches.
    await lockDevice(tx, s);
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${"android:" + b + ":" + l},11))`,
    );
    const ticketOnFile = await findGrant(tx, s, req);
    if (ticketOnFile) return ticketOnFile;
    if (
      (
        await tx.execute(
          sql`SELECT FROM android_offline_cancellations WHERE op=${req.key}`,
        )
      ).rowCount
    )
      throw stockMismatch();
    const {
      rows: [permit],
    } = await tx.execute(sql`SELECT a.approved_by,b.name,least(a.valid_until,
        coalesce(sub.current_period_end,a.valid_until),now()+make_interval(hours=>coalesce(ps.offline_allocation_ttl_hours,24))) AS deadline
      FROM android_offline_approvals a JOIN businesses b ON b.id=a.business_id
      JOIN business_memberships m ON m.user_id=a.user_id AND m.business_id=b.id AND m.status='active'
      JOIN roles r ON r.id=m.role_id AND r.business_id=b.id AND r.slug IN ('owner','manager','cashier')
      JOIN subscriptions sub ON sub.business_id=b.id
      LEFT JOIN pos_settings ps ON ps.business_id=b.id
      JOIN register_sessions rs ON rs.id=${req.shiftId} AND rs.business_id=b.id AND rs.user_id=m.user_id
        AND rs.terminal_id=a.terminal_id AND rs.status='open'
      JOIN pos_terminals pt ON pt.id=a.terminal_id AND pt.business_id=b.id AND pt.location_id=a.location_id
        AND pt.status='active' AND pt.station_hash LIKE ${"installed:" + s.installationId + ":%"}
      WHERE a.business_id=${b} AND a.location_id=${l} AND a.terminal_id=${t}
        AND a.user_id=${s.userId} AND a.installation_id=${s.installationId} AND b.currency='BDT'
        AND a.valid_until>clock_timestamp() FOR UPDATE OF rs,a`);
    if (!permit)
      throw new ForbiddenError(
        "Obtain a named cash allowance for this shift.",
      );
    const expires = Math.min(
      s.expiresAt,
      new Date(String(permit.deadline)).getTime(),
    );
    if (!Number.isFinite(expires) || expires <= Date.now())
      throw new ConflictError("Verify access and allowance expiry.");
    const {
      rows: [used],
    } = await tx.execute(sql`SELECT
      coalesce(sum(poisha) FILTER(WHERE installation_id=${s.installationId} OR terminal_id=${t}),0) AS device,
      coalesce(sum(poisha) FILTER(WHERE business_id=${b} AND location_id=${l}),0) AS branch
      FROM android_offline_grants WHERE state IN ('ready','posted')`);
    if (
      Number(used!.device) + poisha > 1000000 ||
      Number(used!.branch) + poisha > 2000000
    )
      throw new ConflictError(
        "The device or branch allowance is fully reserved.",
      );
    const variants =
      await tx.execute(sql`SELECT v.id,p.name,v.sku FROM product_variants v
      JOIN products p ON p.business_id=v.business_id AND p.id=v.product_id
      WHERE v.business_id=${b} AND v.id=ANY(${sql.param(ids)}::int[]) AND p.status='active' AND v.status='active'
        AND NOT coalesce(v.sold_by_weight,false) AND coalesce(p.tracking_type,'none')='none'
        AND p.offline_policy IN ('allocated','open')`);
    if (
      variants.rowCount !== ids.length ||
      (await getBomsForVariants(b, ids, tx)).size
    )
      throw new BadRequestError("Only untracked, whole base units qualify.");
    const locked = await lockStock(tx, s, ids);
    if (locked.length !== ids.length) throw stockMismatch();
    const held = await tx
      .select({ id: stock.id, qty: totalReservedStockQuantity })
      .from(stock)
      .where(
        inArray(
          stock.id,
          locked.map((r) => r.id),
        ),
      );
    const eligible = await readEligibleStock(tx, b, l, ids, false);
    for (const i of req.items) {
      const row = locked.find((r) => r.variant === i.variantId)!;
      if (
        freeStock(
          row.quantity,
          eligible.get(i.variantId),
          Number(held.find((h) => h.id === row.id)?.qty),
        ) < i.quantity
      )
        throw stockMismatch();
      const change =
        await tx.execute(sql`INSERT INTO offline_allocations(business_id,location_id,terminal_id,variant_id,
        allocated_qty,status,expires_at) VALUES(${b},${l},${t},${i.variantId},${i.quantity},'active',to_timestamp(${expires}/1000.0))
        ON CONFLICT(terminal_id,variant_id) WHERE status='active' DO UPDATE
        SET allocated_qty=offline_allocations.allocated_qty+excluded.allocated_qty,
          expires_at=greatest(offline_allocations.expires_at,excluded.expires_at),updated_at=now()
        WHERE offline_allocations.business_id=${b} AND offline_allocations.location_id=${l}
          AND offline_allocations.browser_cache_id IS NULL
          AND offline_allocations.allocated_qty>=offline_allocations.consumed_qty`);
      if (!change.rowCount) throw stockMismatch();
    }
    const ticket: Ticket = {
      ...req,
      scope: binding(s),
      issued: s.issuedAt,
      expires,
      poisha,
      vat: priced.vat,
      business: String(permit.name),
      ...("facts" in priced ? priced.facts : {}),
      prices: "lines" in priced ? priced.lines : JSON.parse(priced.value).lines,
      names: ids.map((id) => {
        const v = variants.rows.find((i) => i.id === id)!;
        return v.name + " · " + (v.sku || "#" + id);
      }),
    };
    await tx.execute(sql`INSERT INTO android_offline_grants(op,business_id,location_id,terminal_id,user_id,installation_id,
      shift_id,approved_by,scope,issued_at,expires_at,poisha,basket) VALUES(${req.key},${b},${l},${t},${s.userId},${s.installationId},
      ${req.shiftId},${permit.approved_by},${ticket.scope},to_timestamp(${ticket.issued}/1000.0),to_timestamp(${expires}/1000.0),
      ${poisha},${JSON.stringify(ticket)}::jsonb)`);
    return publicTicket(ticket, s.issuedAt);
  });
}

// Decrement only the slot's exact units under the normal stock locks.
// The caller has locked the grant and is inside the sale or release transaction.
async function consume(tx: Tx, s: Scope, ticket: Ticket, releasing: boolean) {
  await lockStock(
    tx,
    s,
    ticket.items.map((i) => i.variantId),
  );
  for (const i of ticket.items) {
    const change = releasing
      ? sql`allocated_qty=allocated_qty-${i.quantity}`
      : sql`consumed_qty=consumed_qty+${i.quantity}`;
    const r =
      await tx.execute(sql`UPDATE offline_allocations SET ${change},updated_at=now()
      WHERE business_id=${s.businessId} AND location_id=${s.locationId} AND terminal_id=${s.terminalId}
        AND variant_id=${i.variantId} AND status='active' AND allocated_qty-consumed_qty>=${i.quantity}`);
    if (r.rowCount !== 1) throw stockMismatch();
  }
}

export async function upload(header: string | undefined, input: unknown, platform: Platform = "android") {
  const s = await authorized(platform, header, "pos.create_sale", "products.view");
  const { key, at, cash, priceRef, total: reviewed } = z
    .object({
      key: z.uuid(),
      priceRef: z.uuid().optional(),
      total: z.number().int().positive().max(200000).optional(),
      at: z.number().int().positive().safe(),
      cash: z.number().int().positive().max(9999999999),
    })
    .strict()
    .parse(input);
  const {
    rows: [row],
  } = await pool.query(
    "SELECT basket,state FROM android_offline_grants WHERE op=$1 AND scope=$2",
    [key, binding(s)],
  );
  if (!row || row.state === "released") throw stockMismatch();
  const ticket = row.basket as Ticket;
  if (
    ticket.priceRef !== priceRef ||
    (ticket.pricingVersion === 2 && (!ticket.frozen || !priceRef || reviewed !== ticket.poisha)) ||
    at < ticket.issued ||
    at >= ticket.expires ||
    at > Date.now() + 2000 ||
    cash < ticket.poisha
  )
    throw new BadRequestError(
      "Review receipt time and cash on the original device.",
    );
  const total = ticket.poisha / 100;
  const sale = saleInputV1.parse({
    saleDate: new Date(at),
    customerId: null,
    idempotencyKey: key,
    reviewedTotal: total,
    items: ticket.items.map((i) => ({
      ...i,
      uomConversionId: null,
      unitPrice: 0,
      discount: null,
    })),
    discount: null,
    vatPercent: 0,
    payments: [{ method: "cash", amount: total, tendered: cash / 100 }],
  });
  const { receipt } = await createSale(
    s.businessId,
    s.locationId,
    s.userId,
    sale,
    s.terminalId,
    {
      desktopShift: ticket.shiftId,
      androidQuote: { expiresAt: ticket.expires, lines: ticket.prices },
      androidAllowance: {
        ...(ticket.frozen ? { pricing: ticket.frozen } : {}),
        async debit(tx) {
          const r = await tx.execute(
            sql`SELECT FROM android_offline_grants WHERE op=${key} AND scope=${binding(s)} AND state='ready' FOR UPDATE`,
          );
          if (!r.rowCount) throw stockMismatch();
          await consume(tx, s, ticket, false);
        },
        async posted(tx, saleId) {
          const r = await tx.execute(
            sql`UPDATE android_offline_grants SET state='posted',sale_id=${saleId} WHERE op=${key} AND state='ready'`,
          );
          if (!r.rowCount) throw stockMismatch();
        },
      },
    },
  );
  return {
    key,
    invoice: receipt.invoiceNumber,
    saleId: receipt.saleId,
    total: Math.round(receipt.finalTotal * 100),
    cash,
    change: Math.round(receipt.change * 100),
    at,
  };
}

// Capacity stays reserved through lost acknowledgements. Only after SQLite
// durably holds the invoice, or has irreversibly surrendered an unused slot,
// can the device resolve it. No automatic reclaim on deadline or logout.
export async function resolve(header: string | undefined, input: unknown, platform: Platform = "android") {
  const s = await authorized(platform, header, "pos.create_sale");
  const { key, saleId } = z
    .object({ key: z.uuid(), saleId: z.number().int().positive().nullable() })
    .strict()
    .parse(input);
  return db.transaction(async (tx) => {
    const {
      rows: [row],
    } =
      await tx.execute(sql`SELECT state,sale_id,basket FROM android_offline_grants
      WHERE op=${key} AND scope=${binding(s)} FOR UPDATE`);
    if (!row || row.sale_id !== saleId) throw stockMismatch();
    const state = saleId === null ? "released" : "confirmed";
    if (row.state !== state) {
      if (row.state !== (saleId === null ? "ready" : "posted"))
        throw stockMismatch();
      if (saleId === null) await consume(tx, s, row.basket as Ticket, true);
      await tx.execute(
        sql`UPDATE android_offline_grants SET state=${state},resolved_at=now() WHERE op=${key}`,
      );
    }
    return { key, state, saleId };
  });
}
