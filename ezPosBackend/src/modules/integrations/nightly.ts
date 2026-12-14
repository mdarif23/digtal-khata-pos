import { isWooDraft, knownWooStatus, matchesWooAmount, matchesWooLines } from "./wooComparison.js";
import type { LocalWooLine, RemoteWooLine } from "./wooComparison.js";
import { hasClearPaymentRisk } from "../../services/payments/provider.js";
import { originalOrderGateway, websiteAccount } from "../../services/payments/websiteGateway.js";
import type { PaymentProvider } from "../../services/payments/provider.js";
import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { getOnlineAvailability } from "../commerce/reservations.service.js";
import { resolvePriceListLines } from "../pricing/priceLists.service.js";
import { readPolicy } from "./channelPolicy.js";
import { ConflictError } from "../../utils/handleError.js";
import type { WoocommerceClient } from "./adapters/woocommerce/woocommerce.client.js";

// A date belongs to the most recent 02:00 Asia/Dhaka boundary. Start one
// durable job per connected site even on restart or a second scheduler.
export async function scheduleNightly(now = new Date(), onlySite?: number) {
  const { rows } =
    await db.execute(sql`WITH day AS (SELECT ((${now.toISOString()}::timestamptz AT TIME ZONE 'Asia/Dhaka')-interval '2 hours')::date AS d),
 candidates AS (SELECT i.id,i.business_id,day.d FROM integrations i CROSS JOIN day JOIN businesses b ON b.id=i.business_id
   WHERE i.status='connected' AND i.platform IN ('custom_storefront','woocommerce')
   AND b.status='active' AND b.mode<>'physical_only'
   AND (i.platform='custom_storefront' OR cardinality(i.hook_ids)=0 OR i.verified_at IS NOT NULL)
   AND (${onlySite ?? null}::int IS NULL OR i.id=${onlySite ?? null})
   AND NOT EXISTS(SELECT 1 FROM channel_reconciliation_runs r WHERE r.integration_id=i.id AND r.business_day=day.d)
   ORDER BY i.id LIMIT 100 FOR UPDATE OF i SKIP LOCKED),
 claimed AS (INSERT INTO channel_reconciliation_runs(business_id,integration_id,business_day,status)
   SELECT business_id,id,d,'queued' FROM candidates ON CONFLICT DO NOTHING RETURNING *)
 INSERT INTO integration_sync_jobs (business_id,integration_id,job_type,payload,source_key,next_attempt_at)
 SELECT business_id,integration_id,'nightly_check',jsonb_build_object('runId',id),'nightly:'||business_day::text,date_trunc('milliseconds',now()) FROM claimed RETURNING id`);
  return rows.length;
}

type Remote = {
  id: number;
  status?: string;
  total?: string;
  line_items?: RemoteWooLine[];
  currency?: string;
  regular_price?: string;
  stock_quantity?: number | null;
  sku?: string;
};
export async function readPages(
  client: Pick<WoocommerceClient, "request">,
  resource: string,
  fields: string,
  visit: (entry: Remote) => void,
) {
  let last = 0;
  for (let page = 1; page <= 10000; page++) {
    const rows = await client.request<Remote[]>(
      "GET",
      resource + "?orderby=id&order=asc&per_page=100&page=" + page + "&_fields=" + fields,
    );
    if (!Array.isArray(rows) || rows.length > 100)
      throw new ConflictError("WooCommerce returned an invalid page.");
    for (const row of rows) {
      if (!Number.isSafeInteger(row.id) || row.id <= last)
        throw new ConflictError("WooCommerce pagination changed. Retry the scan.");
      last = row.id;
      visit(row);
    }
    if (rows.length < 100) return;
  }
  throw new ConflictError("Reconciliation page limit exceeded.");
}

// Findings are observational. They never post a receipt, release inventory,
// alter a historical invoice, or overwrite an external product.
export async function nightlyReport(
  business: number,
  site: number,
  client?: WoocommerceClient,
  override?: PaymentProvider,
) {
  const counts: Record<string, number> = {},
    examples: { problem: string; id: number }[] = [];
  let issues = 0,
    remoteOrders = 0,
    remoteListings = 0,
    checkedVariants = 0;
  function flag(problem: string, id: number) {
    counts[problem] = (counts[problem] ?? 0) + 1;
    issues++;
    if (examples.length < 30) examples.push({ problem, id });
  }
  const { rows: local } = await db.execute<{ id: number; problem: string }>(sql`WITH scoped AS
   (SELECT * FROM sales WHERE business_id=${business} AND integration_id=${site})
 SELECT s.id,'capture_review' AS problem FROM scoped s JOIN online_order_payments p ON p.sale_id=s.id
  WHERE p.status='succeeded' AND (s.status='cancelled' OR p.amount<>s.final_total OR
   NOT EXISTS(SELECT 1 FROM sale_payments sp WHERE sp.sale_id=s.id AND sp.business_id=s.business_id AND sp.payment_method='sslcommerz' AND sp.amount=p.amount))
   AND NOT (s.status='cancelled' AND EXISTS(SELECT 1 FROM sale_order_events e WHERE e.sale_id=s.id AND e.business_id=s.business_id
       AND e.event_type='ops_resolved' AND e.metadata->>'kind'='capture_review' AND e.metadata->>'action'='refund_verified'))
 UNION ALL SELECT s.id,'missing_or_expired_hold' FROM scoped s WHERE s.status='pending'
   AND (NOT EXISTS(SELECT 1 FROM inventory_reservations r WHERE r.sale_id=s.id AND r.status='active') OR
     EXISTS(SELECT 1 FROM inventory_reservations r WHERE r.sale_id=s.id AND r.status='active' AND r.expires_at<now()))
 UNION ALL SELECT s.id,'excess_refund' FROM scoped s WHERE
   (SELECT sum(r.refund_total) FROM sale_refunds r WHERE r.sale_id=s.id)>s.final_total
 UNION ALL SELECT DISTINCT s.id, CASE WHEN l.kind='refund' THEN 'refund_settlement' ELSE 'gateway_settlement' END
 FROM scoped s JOIN sslcommerz_settlement_lines l ON l.business_id=s.business_id AND l.sale_id=s.id
 JOIN sslcommerz_payouts p ON p.business_id=l.business_id AND p.id=l.payout_id
 WHERE p.provider='sslcommerz' AND l.kind IN ('payment','refund')
   AND (l.match_status<>'matched' OR (l.local_poisha IS NOT NULL AND l.local_poisha<>l.gross_poisha))
 UNION ALL SELECT s.id,'missing_woo_link' FROM scoped s WHERE s.channel='woocommerce' AND NOT EXISTS
   (SELECT 1 FROM integration_order_mappings m WHERE m.integration_id=${site} AND m.sale_id=s.id)
 UNION ALL SELECT p.product_id,'incomplete_publication' FROM channel_publications p WHERE p.integration_id=${site} AND p.stage<>'linked'
 UNION ALL SELECT r.external_id::int,'unresolved_order' FROM channel_remote_orders r WHERE r.integration_id=${site} AND r.status<>'linked' AND r.external_id ~ '^[0-9]{1,9}$'
 UNION ALL SELECT x.sale_id,'exchange_overdue' FROM channel_exchange_requests x WHERE x.integration_id=${site} AND x.status='requested' AND x.created_at<now()-interval '24 hours'
 UNION ALL SELECT j.id,'dead_job' FROM integration_sync_jobs j WHERE j.integration_id=${site} AND j.status='dead' AND j.updated_at>=now()-interval '24 hours'
 UNION ALL SELECT d.id,'failed_notification'
 FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id=d.endpoint_id AND e.business_id=d.business_id
 WHERE d.business_id=${business} AND e.integration_id=${site} AND d.status='failed'
   AND e.status<>'archived' AND e.environment='live' AND d.payload->>'test' IS DISTINCT FROM 'true'
 UNION ALL SELECT s.id,'split_total' FROM channel_checkouts c JOIN channel_shipments h ON h.checkout_id=c.id JOIN scoped s ON s.id=h.sale_id
 WHERE c.integration_id=${site} AND c.total<>(SELECT sum(s2.final_total) FROM channel_shipments h2 JOIN scoped s2 ON h2.sale_id=s2.id WHERE h2.checkout_id=c.id)`);
  for (const row of local) flag(row.problem, row.id);
  let gatewayChecks = 0;
  // Compare transaction references independently of the IPN. Leave a full
  // checkout window for notifications. Never turn this read into a capture.
  if (!client) {
    const gateways = new Map<string, PaymentProvider | null>();
    const sessions = await db.execute<{
      id: number;
      tran: string;
      bank: string | null;
      amount: number;
      currency: string;
      status: string;
      reference: string | null;
      provider: string;
    }>(sql`
      SELECT s.id,p.idempotency_key tran,p.status,p.val_id reference,p.provider,
        p.amount::float8 AS amount,p.currency,
        (SELECT CASE WHEN count(*)=1 THEN min(pi.provider_txn_id) END FROM sale_payment_intents pi
          WHERE pi.business_id=p.business_id AND pi.sale_id=p.sale_id AND pi.provider=p.provider) AS bank
        FROM online_order_payments p
       JOIN sales s ON s.id=p.sale_id AND s.business_id=p.business_id
       WHERE s.business_id=${business} AND s.integration_id=${site} AND p.storefront_id IS NULL
       AND p.created_at BETWEEN now()-interval '48 hours' AND now()-interval '30 minutes'
       ORDER BY p.id`);
    for (const session of sessions.rows) {
      if (!gateways.has(session.provider))
        gateways.set(
          session.provider,
          override ?? (await originalOrderGateway(business, session.provider).catch(() => null)),
        );
      const provider = gateways.get(session.provider);
      if (!provider || session.provider !== provider.name) {
        flag("provider_changed", session.id);
        continue;
      }
      if (!provider.lookupPayment) {
        if (websiteAccount(session.provider)) flag("provider_unavailable", session.id);
        continue;
      }
      gatewayChecks++;
      const match = await provider.lookupPayment(session.tran).catch(() => null);
      if (!match || (!match.validationId && !match.status)) {
        flag("provider_unavailable", session.id);
        continue;
      }
      if (match.validationId) {
        if (session.status !== "succeeded" || session.reference !== match.validationId) {
          flag("gateway_capture", session.id);
        } else if (websiteAccount(session.provider)) {
          // A matching reference alone does not prove the settlement amount.
          // Use the original merchant's read-only validator, never the IPN handler.
          const proof = await provider.verifyPayment({ valId: match.validationId }).catch(() => null);
          if (!proof?.valid) {
            flag("provider_unavailable", session.id);
          } else {
            if (
              proof.transactionId !== session.reference ||
              proof.raw.tran_id !== session.tran ||
              !session.bank ||
              proof.raw.bank_tran_id !== session.bank
            )
              flag("gateway_reference", session.id);
            if (proof.currency !== session.currency || proof.amount !== session.amount)
              flag("gateway_amount", session.id);
            if (!hasClearPaymentRisk(proof.raw.risk_level)) flag("gateway_risk", session.id);
          }
        }
      } else if (session.status === "succeeded" || session.status === "pending")
        flag("gateway_status", session.id);
    }
  }
  if (client) {
    const { rows: links } = await db.execute<{
      id: number;
      external_order_id: string;
      status: string;
      amount: number;
      lines: LocalWooLine[];
    }>(sql`SELECT s.id,m.external_order_id,s.status,s.final_total::float8 amount,
        coalesce(jsonb_agg(jsonb_build_object('product',v.external_product_id,
          'variation',v.external_variation_id,'quantity',l.quantity)) FILTER (WHERE l.id IS NOT NULL),'[]') AS lines
      FROM integration_order_mappings m JOIN sales s ON s.id=m.sale_id AND s.business_id=m.business_id
      LEFT JOIN sale_items l ON l.sale_id=s.id AND l.business_id=s.business_id
      LEFT JOIN integration_variant_mappings v ON v.integration_id=m.integration_id
        AND v.ez_variant_id=l.variant_id AND v.business_id=m.business_id
      WHERE m.integration_id=${site} AND m.business_id=${business}
      GROUP BY s.id,m.external_order_id`);
    const known = new Map(links.map((row) => [row.external_order_id, row]));
    await readPages(client, "/orders", "id,status,total,currency,line_items", (order) => {
      if (isWooDraft(order.status)) return;
      remoteOrders++;
      const match = known.get(String(order.id));
      if (!match) {
        flag("remote_order_unlinked", order.id);
        return;
      }
      known.delete(String(order.id));
      if (order.currency !== "BDT" || !matchesWooAmount(order.total, match.amount))
        flag("order_amount", match.id);
      if (!matchesWooLines(order.line_items, match.lines)) flag("order_items", match.id);
      if (
        !knownWooStatus(order.status) ||
        ["cancelled", "failed", "refunded"].includes(order.status?.toLowerCase() ?? "") !==
        ["refunded", "cancelled"].includes(match.status)
      )
        flag("order_status", match.id);
    });
    for (const row of known.values()) flag("remote_order_missing", row.id);
    const policy = await readPolicy(db, business, site);
    const {
      rows: [stock],
    } = await db.execute<{
      id: number;
    }>(sql`SELECT l.id FROM locations l JOIN integrations i ON i.business_id=l.business_id
     WHERE i.id=${site} AND l.status='active' AND (l.id=i.location_id OR (i.location_id IS NULL AND l.is_default)) LIMIT 1`);
    if (!stock) throw new ConflictError("Stock location unavailable.");
    const { rows: variants } = await db.execute<{
      id: number;
      sku: string;
      parent: string;
      child: string | null;
      price: number;
    }>(sql`SELECT v.id,v.sku,m.external_product_id AS parent,m.external_variation_id AS child,v.selling_price::float8 AS price
      FROM integration_variant_mappings m JOIN product_variants v ON v.id=m.ez_variant_id AND v.business_id=m.business_id
      WHERE m.integration_id=${site} AND m.business_id=${business} ORDER BY m.id`);
    const expected = new Map<string, { id: number; sku: string; price: number; qty: number }>();
    const parents = new Set<string>();
    for (let offset = 0; offset < variants.length; offset += 250) {
      const batch = variants.slice(offset, offset + 250);
      const qty = await getOnlineAvailability(
        business,
        stock.id,
        site,
        batch.map((v) => v.id),
      );
      const prices =
        policy?.price_mode === "base"
          ? []
          : await resolvePriceListLines(
              db,
              { businessId: business, locationId: stock.id, channel: "woocommerce", customerId: null },
              batch.map((v) => ({ variantId: v.id, quantity: 1, unitPrice: v.price })),
              { catalog: true },
            );
      batch.forEach((v, index) => {
        if (v.child) parents.add(v.parent);
        const ref = v.parent + ":" + (v.child ?? "");
        if (expected.has(ref)) flag("duplicate_mapping", v.id);
        expected.set(ref, {
          id: v.id,
          sku: v.sku,
          price: prices[index]?.unitPrice ?? v.price,
          qty: qty.get(v.id) ?? 0,
        });
      });
    }
    function inspect(row: Remote, ref: string) {
      remoteListings++;
      const variant = expected.get(ref);
      if (!variant) return;
      checkedVariants++;
      expected.delete(ref);
      if (row.sku !== variant.sku) flag("sku", variant.id);
      if (row.stock_quantity !== variant.qty) flag("stock", variant.id);
      if (!matchesWooAmount(row.regular_price, variant.price)) flag("price", variant.id);
    }
    const fields = "id,sku,regular_price,stock_quantity";
    await readPages(client, "/products", fields, (row) => inspect(row, row.id + ":"));
    for (const parent of parents) {
      if (!/^[1-9][0-9]*$/.test(parent))
        throw new ConflictError("Malformed WooCommerce product reference.");
      await readPages(client, "/products/" + parent + "/variations", fields, (row) =>
        inspect(row, parent + ":" + row.id),
      );
    }
    for (const row of expected.values()) flag("listing_missing", row.id);
  }
  return { issues, counts, examples, gatewayChecks, remoteOrders, remoteListings, checkedVariants };
}
