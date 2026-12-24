import { createHmac } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { env } from "../../config/env.js";
import { db, pool } from "../../db/schema/index.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
} from "../../utils/handleError.js";
import { registerAccess } from "./registerOperations.js";
import { createReceivePurchase } from "../purchases/purchases.service.js";
import { receiveItemsFormSchema } from "../purchases/schemas/receiveItem.schema.js";
import { createPurchaseReturn } from "../purchaseReturn/purchaseReturn.service.js";
import { getSupplierDueRows } from "../dueManagement/dueManagement.service.js";
import { adjustVariantStock } from "../products/products.service.js";
import {
  createStockCountSession,
  submitStockCount,
  approveStockCount,
} from "../stockCount/stockCount.service.js";
import {
  createTransfer,
  authorizeTransfer,
  shipTransfer,
  receiveTransfer,
} from "../stockTransfers/stockTransfers.service.js";
import { publishRealtime } from "../realtime/realtime.service.js";

type Actor = Awaited<ReturnType<typeof registerAccess>>;
const installed = async () =>
  !!(
    await pool.query(
      "SELECT to_regclass('native_stock_operations') AS installed",
    )
  ).rows[0].installed;
export async function stockEnabled() {
  return (
    !env.syncEnabled &&
    (env.nativeReceiving ||
      env.nativePurchaseReturns ||
      env.nativeSupplierBalances ||
      env.nativeCounts ||
      env.nativeAdjustments ||
      env.nativeTransfers) &&
    (await installed())
  );
}
function permissions({ can }: Actor) {
  const inventory = can("inventory.view") && can("products.view");
  const po = inventory && can("purchases.view") && can("products.view_cost");
  const move = inventory && env.nativeTransfers && can("inventory.transfer");
  const count = inventory && env.nativeCounts && can("inventory.adjust");
  return {
    receive: po && env.nativeReceiving && can("purchases.receive"),
    supplierReturn: po && env.nativePurchaseReturns && can("purchases.return"),
    balances:
      env.nativeSupplierBalances &&
      can("suppliers.view_ledger") &&
      can("purchases.view"),
    count,
    approve: count && can("inventory.approve_adjustment"),
    adjust: inventory && env.nativeAdjustments && can("inventory.adjust"),
    transfer: move,
    reserve: move && can("inventory.transfer_approve"),
    ship: move,
    accept: move,
  };
}
const id = z.number().int().positive().max(2147483647);
const key = z.uuid(),
  text = z.string().trim().max(100);
const base = { id, key, tag: z.string().length(64) };
const serials = z
  .array(text.min(1))
  .max(500)
  .default([])
  .refine((a) => new Set(a).size === a.length);
const absolute = z.number().int().nonnegative().max(999999);
const qty = absolute.min(1);
const reason = text.min(3);
const request = z.union([
  z.object({ action: z.literal("menu") }).strict(),
  z
    .object({
      action: z.literal("list"),
      section: z.enum(["stock", "orders", "counts", "transfers", "balances"]),
      query: text,
      after: z.number().int().nonnegative().default(0),
    })
    .strict(),
  z.object({ action: z.literal("recover"), key }).strict(),
  z
    .object({
      action: z.literal("receive"),
      ...base,
      quantity: qty,
      serials,
      batch: text,
      expiry: z.union([z.literal(""), z.iso.date()]),
    })
    .strict(),
  z
    .object({
      action: z.literal("supplierReturn"),
      ...base,
      quantity: qty,
      serials,
      reason,
    })
    .strict(),
  z
    .object({
      action: z.literal("count"),
      ...base,
      quantity: absolute,
      reason,
      serials,
      batch: text,
    })
    .strict(),
  z
    .object({
      action: z.literal("adjust"),
      ...base,
      quantity: absolute,
      reason,
      kind: z.enum(["lost", "damaged", "found", "count_correction"]),
    })
    .strict(),
  z
    .object({
      action: z.literal("transfer"),
      ...base,
      quantity: qty,
      destination: id,
      reason,
    })
    .strict(),
  z
    .object({ action: z.enum(["approve", "reserve", "ship"]), ...base })
    .strict(),
  z
    .object({ action: z.literal("accept"), ...base, quantity: qty, serials })
    .strict(),
]);
type Write = Exclude<
  z.output<typeof request>,
  { action: "menu" | "list" | "recover" }
>;
const deny = () =>
  new ForbiddenError("Check your inventory permissions and branch.");
const stale = () =>
  new ConflictError(
    "The stock or document changed. Reload and review before posting.",
  );
const digest = (data: unknown) =>
  createHmac("sha256", env.jwtSecret)
    .update(JSON.stringify(data))
    .digest("hex");
type Section = "orders" | "stock" | "transfers" | "counts";
const sectionOf = (action: Write["action"]): Section =>
  action === "receive" || action === "supplierReturn"
    ? "orders"
    : action === "approve"
      ? "counts"
      : ["reserve", "ship", "accept"].includes(action)
        ? "transfers"
        : "stock";
type Source = {
  id: number;
  variant: number;
  name: string;
  sku: string;
  tracking: string;
  quantity: number;
  revision: string;
  location_id: number | null;
  document: number;
  reference: string;
  factor: number;
  unit: number | null;
  cost: number;
  price: number;
  returned: number;
  received: number;
  source: number;
  destination: number;
  reserved: number;
  shipped: number;
  counted: number;
  status: string;
  branch: string;
  vendor: string;
  label: string;
  due: number;
  today: string;
};
async function rows(
  tx: Tx,
  actor: Actor,
  section: Section,
  query: string,
  after: number,
  exact?: number,
) {
  const { b, l } = actor;
  const p = permissions(actor);
  const needle = "%" + query.replace(/[\\%_]/g, "\\$&") + "%";
  const select =
    section === "orders"
      ? sql`
 SELECT i.id,i.variant_id AS variant,o.id AS document,o.purchase_order_number AS reference,
 o.status,o.location_id,coalesce(s.name,'Walk-in') AS vendor,
 (i.quantity-i.received_quantity-i.cancelled_quantity)::float8 AS quantity,i.received_quantity::float8 AS received,
 coalesce((SELECT sum(ri.quantity) FROM purchase_return_items ri WHERE ri.business_id=i.business_id AND ri.purchase_item_id=i.id),0)::float8 AS returned,
 i.uom_conversion_id AS unit,coalesce(i.conversion_factor,1)::float8 AS factor,
 coalesce(i.entered_unit_price,i.unit_cost)::float8 AS cost,o.due_amount::float8 AS due,
 to_char(now() AT TIME ZONE b.timezone,'YYYY-MM-DD') AS today,
 i.xmin::text||':'||o.xmin::text AS revision
 FROM purchase_items i JOIN purchases o ON o.id=i.purchase_id AND o.business_id=i.business_id
 JOIN businesses b ON b.id=i.business_id LEFT JOIN suppliers s ON s.business_id=o.business_id AND s.id=o.supplier_id
 WHERE i.business_id=${b} AND (o.location_id=${l} OR o.location_id IS NULL)`
      : section === "counts"
        ? sql`
 SELECT c.id,i.variant_id variant,c.id document,concat('Count #',c.id) AS reference,
 i.expected_quantity::float8 quantity,i.counted_quantity::float8 counted,c.status,
 i.xmin::text||':'||c.xmin::text AS revision
 FROM stock_count_sessions c JOIN stock_count_lines i ON i.session_id=c.id AND i.business_id=c.business_id
 WHERE c.business_id=${b} AND c.location_id=${l} AND c.status='open' AND i.counted_quantity IS NOT NULL
 AND EXISTS(SELECT FROM native_stock_operations n WHERE n.business_id=c.business_id AND n.location_id=c.location_id
 AND n.action='count' AND n.receipt->>'document'=c.id::text)`
        : section === "transfers"
          ? sql`
 SELECT d.id,i.variant_id variant,d.id document,d.transfer_number AS reference,d.status,
 d.from_location_id AS source,d.to_location_id AS destination,concat(f.name,' → ',t.name) AS branch,
 i.quantity::float8 quantity,i.quantity_shipped::float8 shipped,i.quantity_received::float8 received,i.quantity_reserved::float8 reserved,
 i.id AS line,d.authorized_at,d.pending_pick,i.xmin::text||':'||d.xmin::text AS revision
 FROM stock_transfers d JOIN stock_transfer_items i ON i.transfer_id=d.id AND i.business_id=d.business_id
 JOIN locations f ON f.id=d.from_location_id JOIN locations t ON t.id=d.to_location_id
 WHERE d.business_id=${b} AND (d.from_location_id=${l} OR d.to_location_id=${l})
 AND d.status IN ('draft','shipped','partially_received') AND d.pending_pick IS NULL
 AND NOT EXISTS(SELECT FROM stock_transfer_items other WHERE other.transfer_id=d.id AND other.id<>i.id)`
          : sql`SELECT i.variant_id id,i.variant_id variant,'' AS reference,i.quantity::float8 quantity,i.reserved_quantity::float8 reserved,i.xmin::text revision
 FROM inventory_stock i WHERE i.business_id=${b} AND i.location_id=${l}`;
  const { rows: source } =
    await tx.execute(sql`SELECT d.*,v.sku,v.barcode,v.selling_price::float8 price,p.name,coalesce(p.tracking_type,'none') tracking,
  v.xmin::text AS variant_version,p.xmin::text AS product_version
 FROM (${select}) d JOIN product_variants v ON v.id=d.variant AND v.business_id=${b}
 JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
 WHERE d.id>${after} AND ${exact ? sql`d.id=${exact}` : sql`(v.barcode=${query} OR v.sku ILIKE ${needle} OR p.name ILIKE ${needle} OR d.reference ILIKE ${needle} OR d.id::text=${query})`}
 ORDER BY d.id LIMIT 26`);
  return (source as unknown as (Source & { line: number })[]).map((r) => {
    const actions: Write["action"][] = [];
    let detail = "";
    if (section === "orders") {
      detail =
        (r.location_id === null
          ? "Receiving assigns this order to this branch · "
          : "") +
        r.vendor +
        " · " +
        r.status.replaceAll("_", " ") +
        " · " +
        r.quantity +
        " base units outstanding · " +
        (r.received - r.returned) +
        " base units received net · " +
        r.cost +
        " per " +
        (r.unit ? "pack of " + r.factor : "unit");
      if (p.receive && r.quantity > 0) actions.push("receive");
      if (p.supplierReturn && r.received > r.returned)
        actions.push("supplierReturn");
    } else if (section === "counts") {
      detail = "Expected " + r.quantity + " · Counted " + r.counted;
      if (p.approve) actions.push("approve");
    } else if (section === "transfers") {
      detail =
        r.branch +
        " · " +
        r.quantity +
        " requested · " +
        r.reserved +
        " reserved · " +
        r.shipped +
        " sent · " +
        r.received +
        " received";
      if (
        r.tracking === "none" &&
        r.source === l &&
        r.status === "draft" &&
        !r.reserved &&
        p.reserve
      )
        actions.push("reserve");
      if (r.tracking === "none" && r.source === l && r.reserved > 0 && p.ship)
        actions.push("ship");
      if (
        r.tracking === "none" &&
        r.destination === l &&
        r.shipped > r.received &&
        p.accept
      )
        actions.push("accept");
    } else {
      detail = r.quantity + " on hand · " + r.reserved + " reserved";
      if (p.count) actions.push("count");
      if (p.adjust && r.tracking === "none") actions.push("adjust");
      if (p.transfer && r.tracking === "none") actions.push("transfer");
    }
    const view = {
      id: r.id,
      tag: digest([actor.owner, section, r]),
      name: [r.reference, r.name, r.sku].filter(Boolean).join(" · "),
      detail,
      tracking: r.tracking,
      factor: r.factor ?? 1,
      actions,
    };
    return { r, view };
  });
}
async function apply(tx: Tx, a: Actor, c: Write) {
  const { b, l, u } = a,
    owner = a.role === "owner";
  const section = sectionOf(c.action);
  if (section === "orders") {
    await tx.execute(
      sql`SELECT FROM purchases WHERE business_id=${b} AND id=(SELECT purchase_id FROM purchase_items WHERE business_id=${b} AND id=${c.id}) FOR UPDATE`,
    );
  } else if (section === "stock") {
    await tx.execute(
      sql`SELECT FROM product_variants WHERE business_id=${b} AND id=${c.id} FOR UPDATE`,
    );
    await tx.execute(
      sql`SELECT FROM inventory_stock WHERE business_id=${b} AND location_id=${l} AND variant_id=${c.id} FOR UPDATE`,
    );
  } else if (section === "counts") {
    await tx.execute(
      sql`SELECT FROM stock_count_sessions WHERE business_id=${b} AND location_id=${l} AND id=${c.id} FOR UPDATE`,
    );
  } else
    await tx.execute(
      sql`SELECT FROM stock_transfers WHERE business_id=${b} AND id=${c.id} FOR UPDATE`,
    );
  const [entry] = await rows(tx, a, section, "", 0, c.id);
  if (
    !entry ||
    entry.view.tag !== c.tag ||
    !entry.view.actions.includes(c.action)
  )
    throw stale();
  const { r } = entry;
  const variant = r.variant;
  const stock = async () =>
    Number(
      (
        await tx.execute(
          sql`SELECT quantity FROM inventory_stock WHERE business_id=${b} AND location_id=${l} AND variant_id=${variant}`,
        )
      ).rows[0]?.quantity ?? 0,
    );
  const before = await stock();
  let document = r.document ?? variant,
    status = "",
    delta = 0;
  let details: Record<string, unknown> = {};
  if ("serials" in c) {
    const expected = r.tracking === "serial" ? c.quantity * (r.factor ?? 1) : 0;
    if (c.serials.length !== expected)
      throw new BadRequestError(
        "Enter one distinct serial for every base unit on a serial line.",
      );
  }
  switch (c.action) {
    case "receive": {
      if (c.quantity * r.factor > r.quantity) throw stale();
      if (
        r.tracking === "batch" &&
        (!c.batch || !c.expiry || c.expiry <= r.today)
      )
        throw new BadRequestError("Enter the batch and a future expiry date.");
      if (r.tracking !== "batch" && (c.batch || c.expiry))
        throw new BadRequestError("Check the tracking type.");
      const data = receiveItemsFormSchema.parse({
        purchaseId: r.document,
        idempotencyKey: c.key,
        paymentAmount: 0,
        paymentMethod: "cash",
        items: [
          {
            itemId: r.id,
            trackingType: r.tracking,
            receiveNow: c.quantity,
            unitCost: r.cost,
            sellingPrice: r.price,
            uomConversionId: r.unit,
            batches: c.batch
              ? [
                  {
                    batchNumber: c.batch,
                    quantity: c.quantity,
                    expiryDate: c.expiry,
                  },
                ]
              : [],
            serialNumbers: c.serials,
          },
        ],
      });
      const result = await createReceivePurchase(b, l, data, u, false, tx);
      delta = c.quantity * r.factor;
      status =
        result.data.status === "partially_received"
          ? "Partially received"
          : result.data.status.replaceAll("_", " ");
      details = {
        due: result.data.dueAmount,
        landedCost: result.data.landedCost,
      };
      break;
    }
    case "supplierReturn": {
      if (c.quantity * r.factor > r.received - r.returned) throw stale();
      const serialIds = c.serials.length
        ? (
            await tx.execute(sql`SELECT id FROM serial_numbers WHERE business_id=${b} AND location_id=${l}
    AND variant_id=${variant} AND purchase_item_id=${c.id} AND status='in_stock' AND serial_number IN (${sql.join(
      c.serials.map((s) => sql`${s}`),
      sql`,`,
    )}) FOR UPDATE`)
          ).rows.map((s) => Number(s.id))
        : [];
      if (serialIds.length !== c.serials.length) throw stale();
      const result = await createPurchaseReturn(
        b,
        {
          orderId: r.document,
          reason: c.reason,
          changedItems: [
            {
              purchaseItemId: r.id,
              quantity: c.quantity,
              uomConversionId: r.unit,
              ...(serialIds.length && { serialIds }),
            },
          ],
        },
        u,
        l,
        tx,
      );
      delta = -c.quantity * r.factor;
      status = "Returned";
      details = {
        due: result.data.supplierBalance.outstandingAfter,
        credit: result.data.totalAmount,
        returnId: result.data.purchaseReturnId,
        landedCost: result.data.landedCost,
      };
      break;
    }
    case "count": {
      if ((r.tracking === "batch") !== !!c.batch)
        throw new BadRequestError("Check the batch for this count.");
      const session = await createStockCountSession(
        {
          businessId: b,
          locationId: l,
          actorUserId: u,
          variantIds: [variant],
          note: c.reason,
        },
        tx,
      );
      document = session.sessionId;
      await submitStockCount(
        b,
        l,
        document,
        u,
        [
          {
            variantId: variant,
            countedQuantity: c.quantity,
            ...(c.batch && { batchNumber: c.batch }),
            ...(r.tracking === "serial" && { presentSerials: c.serials }),
          },
        ],
        false,
        tx,
      );
      status = "Count saved for approval";
      details = { counted: c.quantity };
      break;
    }
    case "approve": {
      await approveStockCount(b, l, r.document, u, undefined, tx);
      delta = r.counted - r.quantity;
      status = "Count approved";
      break;
    }
    case "adjust": {
      if (
        (c.kind === "found" && c.quantity < before) ||
        (["lost", "damaged"].includes(c.kind) && c.quantity > before)
      )
        throw new BadRequestError("Check the adjustment direction.");
      if (c.quantity === before)
        throw new BadRequestError("The quantity is unchanged.");
      await adjustVariantStock(
        b,
        l,
        variant,
        { newQuantity: c.quantity, reason: c.kind, notes: c.reason },
        u,
        tx,
      );
      delta = c.quantity - before;
      status = "Stock adjusted";
      break;
    }
    case "transfer": {
      const created = await createTransfer(
        b,
        u,
        owner,
        {
          requestId: c.key,
          fromLocationId: l,
          toLocationId: c.destination,
          notes: c.reason,
          items: [{ variantId: variant, quantity: c.quantity }],
        },
        null,
        null,
        tx,
      );
      document = created.id;
      status = created.transferNumber + " · Draft";
      break;
    }
    case "reserve": {
      const d = await authorizeTransfer(b, u, owner, r.id, {}, undefined, tx);
      status = d.transferNumber + " · Reserved";
      break;
    }
    case "ship": {
      const d = await shipTransfer(
        b,
        u,
        owner,
        r.id,
        { requestId: c.key, items: [{ itemId: r.line, quantity: r.reserved }] },
        tx,
      );
      delta = -r.reserved;
      status = d.transferNumber + " · " + d.status.replaceAll("_", " ");
      break;
    }
    case "accept": {
      if (c.quantity > r.shipped - r.received) throw stale();
      const d = await receiveTransfer(
        b,
        u,
        owner,
        r.id,
        {
          requestId: c.key,
          items: [
            {
              itemId: r.line,
              quantity: c.quantity,
              expectedReceived: r.received,
              ...(c.serials.length && { receivedSerials: c.serials }),
            },
          ],
        },
        tx,
      );
      delta = c.quantity;
      status = d.transferNumber + " · " + d.status.replaceAll("_", " ");
      break;
    }
  }
  const after = await stock();
  if (Math.abs(after - before - delta) > 1e-6)
    throw new ConflictError(
      "Stock reconciliation failed. Review this document.",
    );
  return { document, variant, status, before, after, delta, ...details };
}
export async function stockOperation(
  header: string | undefined,
  input: unknown,
) {
  if (env.syncEnabled) throw deny();
  const a = await registerAccess(header, true);
  if (!(await installed())) throw deny();
  const { b, l, u, t, owner } = a,
    p = permissions(a);
  const c = request.parse(input);
  if (c.action === "menu") {
    const locations = p.transfer
      ? (
          await pool.query(
            `SELECT id,name FROM locations l WHERE business_id=$1 AND status='active' AND id<>$2
   AND ($3 OR EXISTS(SELECT FROM user_location_assignments WHERE business_id=$1 AND user_id=$4 AND location_id=l.id)) ORDER BY name`,
            [b, l, a.role === "owner", u],
          )
        ).rows
      : [];
    return {
      locations,
      sections: [
        ...(p.count || p.adjust || p.transfer ? ["stock"] : []),
        ...(p.receive || p.supplierReturn ? ["orders"] : []),
        ...(p.balances ? ["balances"] : []),
        ...(p.approve ? ["counts"] : []),
        ...(p.transfer ? ["transfers"] : []),
      ],
    };
  }
  if (c.action === "list") {
    const section = c.section;
    if (section === "balances") {
      if (!p.balances) throw deny();
      const balances = await getSupplierDueRows(
        b,
        { search: c.query, status: "all", overdueDays: 30 },
        { locationId: l, after: c.after },
      );
      return balances.map((r) => ({
        id: r.purchaseId,
        name: [r.supplierName ?? "Walk-in", r.purchaseInvoice].join(" · "),
        detail: "Outstanding " + r.outstandingAmount.toFixed(2),
        actions: [],
      }));
    }
    if (
      !(section === "orders"
        ? p.receive || p.supplierReturn
        : section === "stock"
          ? p.count || p.adjust || p.transfer
          : section === "counts"
            ? p.approve
            : p.transfer)
    )
      throw deny();
    return db.transaction(async (tx) =>
      (await rows(tx, a, section, c.query, c.after)).map((i) => i.view),
    );
  }
  const hash = digest(c);
  const result = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${c.key},113))`,
    );
    const {
      rows: [prior],
    } = await tx.execute(
      sql`SELECT owner_hash,request_hash,receipt FROM native_stock_operations WHERE op=${c.key}`,
    );
    if (prior) {
      if (
        prior.owner_hash !== owner ||
        (c.action !== "recover" && prior.request_hash !== hash)
      )
        throw stale();
      return { receipt: prior.receipt, created: false };
    }
    if (c.action !== "recover" && !p[c.action]) throw deny();
    const receipt =
      c.action === "recover"
        ? { key: c.key, action: "cancelled", status: "Not recorded" }
        : {
            key: c.key,
            action: c.action,
            id: c.id,
            ...(await apply(tx, a, c)),
          };
    await tx.execute(sql`INSERT INTO native_stock_operations(op,owner_hash,business_id,location_id,terminal_id,user_id,action,request_hash,receipt)
  VALUES(${c.key},${owner},${b},${l},${t},${u},${receipt.action},${hash},${JSON.stringify(receipt)}::jsonb)`);
    await recordAuditInTx(tx, {
      businessId: b,
      locationId: l,
      actorUserId: u,
      action: "inventory.native_" + receipt.action,
      entityType: "inventory_stock",
      entityId: "variant" in receipt ? receipt.variant : null,
      requestId: c.key,
      metadata: { terminalId: t, ...receipt },
    });
    return { receipt, created: true };
  });
  if (result.created && c.action !== "recover")
    publishRealtime(b, l, { kind: "stock.changed", locationId: l });
  return result.receipt;
}
