import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { commissionEntries } from "../../db/schema/commission.js";
import { sales } from "../../db/schema/sales.js";
import { getBusinessTimezone, todayForBusiness } from "../../services/ledger.js";
import { recordAuditInTx } from "../../services/audit.js";
import { attributedCustomerSql, identityJoinsSql } from "../customerIntelligence/customerAnalytics.js";
import { merchandiseRevenueSql, netRefundSql } from "../../utils/salesReportingAmounts.js";
import type { Tx } from "../../services/audit.js";

/** Evaluate the original first purchase using the same identities and merchandise basis as CRM. */
export async function referralForSale(tx: Tx, businessId: number, saleId: number, timezone: string) {
  const { rows } = await tx.execute<{ acquisitionId: number; eligibleOn: string; qualifyingAmount: boolean }>(sql`
    WITH candidate AS (
      SELECT s.*, ${attributedCustomerSql} AS canonical_id
      FROM sales s ${identityJoinsSql}
      WHERE s.business_id=${businessId} AND s.id=${saleId} AND s.status='completed'
    )
    SELECT a.id AS "acquisitionId",
      ((s.created_at AT TIME ZONE ${timezone})::date + a.return_days)::text AS "eligibleOn",
      round(((${merchandiseRevenueSql}) - coalesce((
        SELECT sum(${netRefundSql(sql`r.refund_total`, sql`s.vat`, sql`s.final_total`)}) FROM sale_refunds r
        WHERE r.business_id=s.business_id AND r.sale_id=s.id
      ),0)) * 100) >= a.minimum_minor AS "qualifyingAmount"
    FROM candidate s
    JOIN LATERAL (
      SELECT a.* FROM crm_acquisitions a
      LEFT JOIN crm_customer_links identity ON identity.business_id=a.business_id AND identity.source_id=a.customer_id
      WHERE a.business_id=s.business_id AND coalesce(identity.target_id,a.customer_id)=s.canonical_id
      ORDER BY (a.customer_id=s.canonical_id) DESC, a.id LIMIT 1
    ) a ON true
    LEFT JOIN crm_customer_links referrer ON referrer.business_id=a.business_id AND referrer.source_id=a.referred_by
    WHERE a.source='referral' AND a.location_id=s.location_id AND a.created_at <= s.created_at
      AND coalesce(referrer.target_id,a.referred_by) <> s.canonical_id
      AND NOT EXISTS (
        SELECT 1 FROM sales s ${identityJoinsSql}, candidate first
        WHERE s.business_id=first.business_id AND s.status IN ('completed','refunded')
          AND ${attributedCustomerSql}=first.canonical_id AND (s.created_at,s.id)<(first.created_at,first.id)
      )
  `);
  return rows[0] ?? null;
}

export function reconcileReferralCommissions(businessId: number, actorUserId: number, locations: number[] | null) {
  return db.transaction(async (tx) => {
    const today = await todayForBusiness(tx, businessId);
    const timezone = await getBusinessTimezone(tx, businessId);
    const invoices = await tx.select({ id: sales.id, locationId: sales.locationId }).from(sales).where(and(
      eq(sales.businessId, businessId), locations === null ? undefined : inArray(sales.locationId, locations),
      sql`EXISTS (SELECT 1 FROM commission_entries e WHERE e.business_id=${businessId} AND e.sale_id=${sales.id}
        AND e.status='calculated' AND e.evidence->>'referralEligibleOn' <= ${today}
        AND (${sales.status} <> 'completed' OR (${sales.paymentStatus}='paid' AND (
          coalesce(e.evidence->>'requiresDelivery','false')='false' OR ${sales.fulfillmentStatus} IN ('delivered','picked_up','partially_returned')
        ))))`,
    )).orderBy(sales.id).limit(100).for("update", { skipLocked: true });
    let released = 0;
    let closed = 0;
    for (const invoice of invoices) {
      const qualification = await referralForSale(tx, businessId, invoice.id, timezone);
      const entries = await tx.select({ id: commissionEntries.id, evidence: commissionEntries.evidence }).from(commissionEntries).where(and(
        eq(commissionEntries.businessId, businessId), eq(commissionEntries.saleId, invoice.id), eq(commissionEntries.status, "calculated"),
        sql`${commissionEntries.evidence}->>'referralEligibleOn' <= ${today} AND EXISTS (
          SELECT 1 FROM sales invoice WHERE invoice.business_id=${businessId} AND invoice.id=${invoice.id}
            AND (invoice.status <> 'completed' OR (invoice.payment_status='paid' AND (
              coalesce(${commissionEntries.evidence}->>'requiresDelivery','false')='false'
              OR invoice.fulfillment_status IN ('delivered','picked_up','partially_returned')
            )))
        )`,
      )).orderBy(commissionEntries.id).for("update");
      for (const entry of entries) {
        if (qualification && qualification.eligibleOn > today) continue;
        const qualified = qualification?.qualifyingAmount === true && qualification.acquisitionId === entry.evidence?.referralAcquisitionId;
        await tx.update(commissionEntries).set({ status: qualified ? "pending" : "reversed", updatedAt: new Date(),
          reason: qualified ? "Qualified CRM referral after the return window" : "CRM referral did not qualify after the return window",
        }).where(and(eq(commissionEntries.businessId, businessId), eq(commissionEntries.id, entry.id)));
        await recordAuditInTx(tx, { businessId, actorUserId, locationId: invoice.locationId, entityType: "commission_entry",
          entityId: entry.id, action: qualified ? "commission.referral_qualified" : "commission.referral_closed" });
        if (qualified) released++;
        else closed++;
      }
    }
    return { released, closed };
  });
}
