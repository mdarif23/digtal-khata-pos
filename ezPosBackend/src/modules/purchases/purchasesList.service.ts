import { sql, type SQL } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { deriveLandedCostStatus } from "./purchases.service.js";
import type { PurchaseListQuery } from "./purchasesList.schema.js";

// Takes the caller's server-verified businessId (from requireBusinessContext).

/**
 * Purchase-list summary row (Phase 4/5). ONE grouped query: header +
 * supplier + landed-cost status + item aggregates + return aggregates.
 * Receiving status and return status are SERVER-AUTHORITATIVE and
 * independent:
 * - receivingStatus mirrors the purchase's receiving workflow state.
 * - returnStatus derives from actual accepted received quantities vs
 *   actual returned quantities (NULL = no returns).
 * - fullyCancelled flags workflow-complete purchases with ZERO accepted
 *   goods (they must never read as received goods in the UI).
 *
 * Outstanding quantity is clamped at zero per line (over-receiving must
 * not produce negative outstanding). All money fields come from the
 * purchase header (the denormalized figures maintained by the receiving,
 * return, payment and resolution flows) — exact numeric arithmetic
 * server-side, converted to numbers only for transport.
 */
export interface PurchaseListItem {
  id: number;
  purchaseOrderNumber: string;
  purchaseDate: string;
  supplierId: number | null;
  supplierName: string | null;
  supplierPhone: string | null;
  receivingStatus: "ordered" | "partially_received" | "received";
  returnStatus: "Returned" | "Partially returned" | null;
  // Phase P5 (PO communication): current supplier response — a SEPARATE
  // status concept from receivingStatus; never mutated by sending/recording
  // a communication.
  supplierResponseStatus:
    | "awaiting_response"
    | "accepted"
    | "rejected"
    | "changes_requested"
    | "partially_accepted";
  // UX follow-up: the latest communication (any channel) so the list can
  // show a sent indicator without opening the drawer. Null = nothing sent.
  lastCommunication: {
    channel: "whatsapp" | "email" | "pdf_download" | "print";
    status: string;
    at: string;
  } | null;
  fullyCancelled: boolean;

  totalItems: number;
  orderedQuantity: number;
  acceptedReceivedQuantity: number;
  rejectedQuantity: number;
  cancelledQuantity: number;
  returnedQuantity: number;
  outstandingQuantity: number;

  subtotal: number;
  discount: number;
  tax: number;
  shippingCost: number;
  landedCostStatus: "pending" | "allocated" | null;

  totalAmount: number;
  paidAmount: number;
  dueAmount: number;
  paymentStatus: "paid" | "unpaid" | "partial";

  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PurchaseListPage {
  data: PurchaseListItem[];
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
  };
  /** Tab counts + cards, scoped to the active data filters (search,
   *  supplier, dates) but NEVER to the page — they always describe the
   *  full filtered set. */
  counts: {
    all: number;
    ordered: number;
    partially_received: number;
    received: number;
    partially_returned: number;
    returned: number;
    cancelled: number;
  };
  summary: {
    totalPurchases: number;
    awaitingReceipt: number;
    outstandingBalance: number;
  };
}

/** Sort whitelist — user input never reaches ORDER BY unquoted. */
const SORT_COLUMNS: Record<PurchaseListQuery["sortBy"], string> = {
  purchaseDate: "p.purchase_date",
  totalAmount: "p.total_amount",
  dueAmount: "p.due_amount",
  purchaseOrderNumber: "p.purchase_order_number",
};

export async function listPurchases(
  businessId: number,
  query: PurchaseListQuery,
): Promise<PurchaseListPage> {
  // ---- WHERE (row-shaping filters) -------------------------------------
  const conditions: SQL[] = [sql`p.business_id = ${businessId}`];
  const tabConditions: SQL[] = [];

  if (query.search) {
    const pattern = `%${query.search}%`;
    // Search scope (Phase 2 §2.4): PO number, supplier name + phone, notes,
    // plus product/SKU/barcode via a tenant-scoped set of purchase IDs.
    conditions.push(sql`(
      p.purchase_order_number ILIKE ${pattern}
      OR s.name ILIKE ${pattern}
      OR s.phone ILIKE ${pattern}
      OR p.notes ILIKE ${pattern}
      OR p.id IN (
        SELECT sx.purchase_id
        FROM purchase_items sx
        JOIN product_variants sv ON sv.id = sx.variant_id
        JOIN products sp ON sp.id = sv.product_id
        WHERE sx.business_id = ${businessId}
          AND (sv.sku ILIKE ${pattern} OR sv.barcode ILIKE ${pattern} OR sp.name ILIKE ${pattern})
      )
    )`);
  }
  if (query.supplierId !== undefined) {
    conditions.push(sql`p.supplier_id = ${query.supplierId}`);
  }
  if (query.dateFrom !== undefined) {
    conditions.push(sql`p.purchase_date >= ${query.dateFrom}`);
  }
  if (query.dateTo !== undefined) {
    conditions.push(sql`p.purchase_date <= ${query.dateTo}`);
  }
  // Status-dimension filters (receiving/return/cancelled) apply to the
  // DATA page only — the stats CTE keeps the full distribution so tab
  // badges stay stable regardless of the active tab.
  if (query.receivingStatus !== undefined) {
    tabConditions.push(sql`receiving_status = ${query.receivingStatus}`);
    // Tab semantics (Phase 2 §2.2): "Received" excludes fully-returned
    // and fully-cancelled orders.
    if (query.receivingStatus === "received") {
      tabConditions.push(sql`return_status IS DISTINCT FROM 'Returned'`, sql`fully_cancelled IS NOT TRUE`);
    }
  }
  const where = sql.join(conditions, sql` AND `);
  if (query.returnStatus !== undefined) {
    tabConditions.push(sql`return_status = ${query.returnStatus}`);
  }
  if (query.fullyCancelled !== undefined) {
    tabConditions.push(sql`(fully_cancelled IS TRUE) = ${query.fullyCancelled === "true"}`);
  }
  const matchesTab = tabConditions.length ? sql.join(tabConditions, sql` AND `) : sql`true`;

  // ---- Stable sort: whitelisted column + unique id tie-breaker ----------
  const sortColumn = SORT_COLUMNS[query.sortBy];
  const direction = query.sortOrder === "asc" ? sql`ASC` : sql`DESC`;
  const orderBy = sql`ORDER BY ${sql.raw(sortColumn)} ${direction}, p.id ${direction}`;
  const limitOffset = sql` LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`;

  // Roll up from the matched headers so orders with no lines are retained
  // and the planner cannot rerun the aggregate while joining it back to the
  // headers. Page rows and dashboard counts share this snapshot.
  const result = await db.execute<Record<string, unknown>>(sql`
    WITH matches AS MATERIALIZED (
      SELECT p.id, p.purchase_order_number, p.purchase_date, p.status AS receiving_status,
             p.total_amount, p.due_amount
      FROM purchases p
      LEFT JOIN suppliers s ON s.id = p.supplier_id
      WHERE ${where}
    ), metrics AS (
      SELECT
        m.*,
        COUNT(pi.id)::int AS total_items,
        COALESCE(SUM(pi.quantity), 0)::float8 AS ordered_quantity,
        COALESCE(SUM(pi.received_quantity), 0)::float8 AS accepted_received_quantity,
        COALESCE(SUM(pi.rejected_quantity), 0)::float8 AS rejected_quantity,
        COALESCE(SUM(pi.cancelled_quantity), 0)::float8 AS cancelled_quantity,
        COALESCE(SUM(GREATEST(pi.quantity - pi.received_quantity - pi.cancelled_quantity, 0)), 0)::float8 AS outstanding_quantity,
        COALESCE(SUM(ret.returned_quantity), 0)::float8 AS returned_quantity,
        CASE
          WHEN COALESCE(SUM(ret.returned_quantity), 0) = 0 THEN NULL
          WHEN COALESCE(SUM(ret.returned_quantity), 0) >= COALESCE(SUM(pi.received_quantity), 0)
            THEN 'Returned'
          ELSE 'Partially returned'
        END AS return_status,
        (
          COALESCE(SUM(pi.received_quantity), 0) = 0
          AND COALESCE(SUM(pi.cancelled_quantity), 0) > 0
        ) AS fully_cancelled
      FROM matches m
      LEFT JOIN purchase_items pi ON pi.purchase_id = m.id AND pi.business_id = ${businessId}
      LEFT JOIN (
        -- Aggregate returns per item so multiple returns cannot multiply item quantities.
        SELECT pri.purchase_item_id, SUM(pri.quantity) AS returned_quantity
        FROM purchase_return_items pri
        WHERE pri.business_id = ${businessId}
        GROUP BY pri.purchase_item_id
      ) ret ON ret.purchase_item_id = pi.id
      GROUP BY m.id, m.purchase_order_number, m.purchase_date, m.receiving_status, m.total_amount, m.due_amount
    ), classified AS MATERIALIZED (
      SELECT metrics.*, (${matchesTab}) AS active
      FROM metrics
    ), page_orders AS (
      SELECT p.* FROM classified p WHERE p.active ${orderBy} ${limitOffset}
    ), stats AS (
      SELECT
        COUNT(*) FILTER (WHERE active)::int AS filtered_total,
        COUNT(*) FILTER (WHERE active AND receiving_status <> 'received')::int AS filtered_awaiting,
        COALESCE(SUM(due_amount) FILTER (WHERE active), 0)::float8 AS filtered_outstanding,
        COUNT(*)::int AS all_count,
        COUNT(*) FILTER (WHERE receiving_status = 'ordered')::int AS ordered,
        COUNT(*) FILTER (WHERE receiving_status = 'partially_received')::int AS partially_received,
        COUNT(*) FILTER (WHERE receiving_status = 'received' AND return_status IS DISTINCT FROM 'Returned'
          AND fully_cancelled IS NOT TRUE)::int AS received,
        COUNT(*) FILTER (WHERE return_status = 'Partially returned')::int AS partially_returned,
        COUNT(*) FILTER (WHERE return_status = 'Returned')::int AS returned,
        COUNT(*) FILTER (WHERE fully_cancelled)::int AS cancelled
      FROM classified
    )
    SELECT stats.*, p.*, header.supplier_id, header.subtotal, header.discount, header.tax,
           header.shipping_cost, header.paid_amount, header.payment_status,
           header.supplier_response_status, header.notes, header.created_at, header.updated_at,
           s.name AS supplier_name, s.phone AS supplier_phone,
           lc.status AS landed_cost_doc_status, lc.pending_allocation_amount AS landed_cost_pending,
           last_comm.channel AS last_comm_channel, last_comm.status AS last_comm_status,
           last_comm.created_at AS last_comm_at
    FROM stats
    LEFT JOIN page_orders p ON true
    LEFT JOIN purchases header ON header.id = p.id
    LEFT JOIN suppliers s ON s.id = header.supplier_id
    LEFT JOIN landed_costs lc ON lc.purchase_id = p.id AND lc.business_id = ${businessId}
    LEFT JOIN LATERAL (
      SELECT pc.channel, pc.status, pc.created_at
      FROM purchase_communications pc
      WHERE pc.purchase_id = p.id AND pc.business_id = ${businessId}
      ORDER BY pc.created_at DESC, pc.id DESC
      LIMIT 1
    ) last_comm ON true
    ${orderBy}
  `);

  const stats = result.rows[0];
  const totalItems = Number(stats?.all_count ?? 0);
  const totalPages = Math.ceil(totalItems / query.pageSize);

  return {
    data: result.rows.filter((row) => row.id != null).map(mapListRow),
    pagination: {
      page: query.page,
      pageSize: query.pageSize,
      totalItems,
      totalPages,
    },
    counts: {
      all: totalItems,
      ordered: Number(stats?.ordered ?? 0),
      partially_received: Number(stats?.partially_received ?? 0),
      received: Number(stats?.received ?? 0),
      partially_returned: Number(stats?.partially_returned ?? 0),
      returned: Number(stats?.returned ?? 0),
      cancelled: Number(stats?.cancelled ?? 0),
    },
    summary: {
      totalPurchases: Number(stats?.filtered_total ?? 0),
      awaitingReceipt: Number(stats?.filtered_awaiting ?? 0),
      outstandingBalance: Number(stats?.filtered_outstanding ?? 0),
    },
  };
}

function mapListRow(row: Record<string, unknown>): PurchaseListItem {
  const landedCostDocStatus = row.landed_cost_doc_status as string | null;
  const landedCostPending = row.landed_cost_pending as string | null;
  return {
    id: Number(row.id),
    purchaseOrderNumber: String(row.purchase_order_number),
    purchaseDate: String(row.purchase_date),
    supplierId: row.supplier_id === null ? null : Number(row.supplier_id),
    supplierName: (row.supplier_name as string | null) ?? null,
    supplierPhone: (row.supplier_phone as string | null) ?? null,
    receivingStatus: row.receiving_status as PurchaseListItem["receivingStatus"],
    returnStatus: (row.return_status as PurchaseListItem["returnStatus"]) ?? null,
    supplierResponseStatus: (row.supplier_response_status as PurchaseListItem["supplierResponseStatus"]) ?? "awaiting_response",
    lastCommunication:
      row.last_comm_channel != null
        ? {
            channel: row.last_comm_channel as NonNullable<PurchaseListItem["lastCommunication"]>["channel"],
            status: String(row.last_comm_status),
            at: String(row.last_comm_at),
          }
        : null,
    fullyCancelled: Boolean(row.fully_cancelled),

    totalItems: Number(row.total_items),
    orderedQuantity: Number(row.ordered_quantity),
    acceptedReceivedQuantity: Number(row.accepted_received_quantity),
    rejectedQuantity: Number(row.rejected_quantity),
    cancelledQuantity: Number(row.cancelled_quantity),
    returnedQuantity: Number(row.returned_quantity),
    outstandingQuantity: Number(row.outstanding_quantity),

    subtotal: Number(row.subtotal),
    discount: Number(row.discount),
    tax: Number(row.tax),
    shippingCost: Number(row.shipping_cost),
    landedCostStatus: deriveLandedCostStatus({
      landedCostDocStatus,
      landedCostPending,
    }),

    totalAmount: Number(row.total_amount),
    paidAmount: Number(row.paid_amount),
    dueAmount: Number(row.due_amount),
    paymentStatus: row.payment_status as PurchaseListItem["paymentStatus"],

    notes: (row.notes as string | null) ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
