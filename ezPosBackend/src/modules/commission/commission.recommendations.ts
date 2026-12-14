import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { getBusinessTimezone, todayForBusiness } from "../../services/ledger.js";
import { getTargetAchievements } from "./commission.service.js";

type Signal = { type: string; subject: string; evidence: string; current: string; suggestion: string;
  priority: "review" | "high"; sufficiency: string };

export async function commissionRecommendations(businessId: number, from: string, to: string) {
  const [timezone, today] = await Promise.all([getBusinessTimezone(db, businessId), todayForBusiness(db, businessId)]);
  const [targets, activity] = await Promise.all([
    getTargetAchievements(businessId, null),
    db.execute<Signal>(sql`
      WITH period_entries AS MATERIALIZED (
        SELECT e.* FROM commission_entries e
        WHERE e.business_id=${businessId} AND e.created_at >= (${from}::date::timestamp AT TIME ZONE ${timezone})
          AND e.created_at < ((${to}::date+1)::timestamp AT TIME ZONE ${timezone}) AND e.status<>'calculated'
      ), rule_cost AS (
        SELECT count(*) AS n,rule_id, max(rule_name_snapshot) AS name,
          sum(amount) FILTER(WHERE amount>0) AS expense, -sum(amount) FILTER(WHERE amount<0) AS adjustments
        FROM period_entries GROUP BY rule_id
      ), line_evidence AS (
        SELECT e.rule_id,max(e.rule_name_snapshot) AS name,i.variant_id,p.name AS product,
          count(*) AS sample, sum(l.revenue*coalesce(l.share_bps,e.share_bps,10000)/10000) AS revenue,
          sum((l.revenue-l.cost)*coalesce(l.share_bps,e.share_bps,10000)/10000) AS profit
        FROM (SELECT *, (evidence->>'shareBps')::int AS share_bps FROM period_entries
          WHERE amount>0 AND evidence IS NOT NULL) e
        CROSS JOIN LATERAL jsonb_to_recordset(coalesce(e.evidence->'lines','[]'::jsonb))
          AS raw("saleItemId" integer,revenue numeric,cost numeric,"shareBps" integer)
        CROSS JOIN LATERAL (SELECT raw.revenue,raw.cost,raw."shareBps" AS share_bps) l
        JOIN sale_items i ON i.business_id=e.business_id AND i.sale_id=e.sale_id AND i.id=raw."saleItemId"
        JOIN product_variants v ON v.business_id=i.business_id AND v.id=i.variant_id
        JOIN products p ON p.business_id=v.business_id AND p.id=v.product_id
        WHERE l.cost IS NOT NULL GROUP BY e.rule_id,i.variant_id,p.name
      ), current_versions AS (
        SELECT DISTINCT ON (coalesce(family_id,id)) * FROM commission_rules
        WHERE business_id=${businessId} AND effective_on <= ${today}::date AND review_state IN ('published','archived')
        ORDER BY coalesce(family_id,id),effective_on DESC,id DESC
      ), signals AS (
        SELECT 'refund_adjustments' AS type,name AS subject,'Commission reversals during the selected period' AS evidence,
          round(100*adjustments/expense,1)::text || '% of positive awards' AS current,
          'Review attribution and refund rules for the plan.' AS suggestion,'high' AS priority,
          n::text || ' recorded entries' AS sufficiency
        FROM rule_cost WHERE expense>0 AND adjustments>=expense*0.25 AND n>=3
        UNION ALL
        SELECT 'plan_cost', cost.name,'Positive awards compared with costed merchandise under this rule',
          round(100*cost.expense/nullif(basis.profit,0),1)::text || '% of gross profit',
          'Simulate a lower or profit-based rate and compare the expected expense.', 'high',basis.sample::text || ' costed lines'
        FROM rule_cost cost JOIN (SELECT rule_id,sum(profit) AS profit,sum(sample) AS sample FROM line_evidence GROUP BY rule_id) basis
          ON basis.rule_id=cost.rule_id WHERE basis.profit>0 AND cost.expense>=basis.profit*0.4 AND basis.sample>=3
        UNION ALL
        SELECT 'low_margin_product', product || ' · ' || name,'Historical commissioned lines with saved costs',
          round(100*profit/nullif(revenue,0),1)::text || '% gross margin',
          'Compare a profit-based rate or a minimum gross margin for this product.', 'review',sample::text || ' costed lines'
        FROM line_evidence WHERE revenue>0 AND profit<revenue*0.1 AND sample>=3
        UNION ALL
        SELECT 'incentive_below_target', p.name,'Most recent reconciliation in the selected interval',
          info.measured::text || ' of ' || p.target::text,'Review the target and participation before repeating the program.', 'review','Reconciled period'
        FROM commission_incentives p JOIN LATERAL (
          SELECT (a.after_state->>'measured')::numeric AS measured FROM audit_log a WHERE a.business_id=p.business_id
            AND a.entity_id=p.id AND a.action='commission.incentive_reconciled' AND (a.created_at AT TIME ZONE ${timezone})::date BETWEEN ${from}::date AND ${to}::date
          ORDER BY a.id DESC LIMIT 1
        ) info ON true WHERE p.business_id=${businessId} AND p.target>0 AND info.measured<p.target
        UNION ALL
        SELECT 'clearance_opportunity', 'Variant #' || action.variant_id, 'Approved inventory clearance action',
          'Action #' || action.id, 'Review a margin-protected incentive for this clearance action.', 'review','Active inventory action'
        FROM inventory_health_actions action WHERE action.business_id=${businessId} AND action.type='clearance' AND action.status='in_progress'
        UNION ALL
        SELECT 'overdue_collections', 'Location #' || s.location_id, 'Completed sales with documented collection dates',
          sum(s.due_amount)::text || ' outstanding', 'Review a collection-based incentive for documented overdue invoices.',
          'review',count(*)::text || ' documented overdue invoices'
        FROM sales s WHERE s.business_id=${businessId} AND s.status='completed' AND s.due_amount>0 AND s.collection_due_date<${today}::date
        GROUP BY s.location_id HAVING count(*)>=3
        UNION ALL
        SELECT 'competing_rules', a.name || ' · ' || b.name, 'Active replacement rules have the same configured scope and priority',
          'Two active rules', 'Review specificity and priority before editing either plan.', 'review', 'Matching rule configurations'
        FROM current_versions a JOIN current_versions b ON a.id<b.id AND a.user_id IS NOT DISTINCT FROM b.user_id
          AND a.category_id IS NOT DISTINCT FROM b.category_id AND a.product_id IS NOT DISTINCT FROM b.product_id
          AND (a.policy-ARRAY['maxAmount','monthlyLimit','startsOn','endsOn'])=(b.policy-ARRAY['maxAmount','monthlyLimit','startsOn','endsOn'])
        WHERE a.is_active AND b.is_active AND NOT coalesce((a.policy->>'stack')::boolean,false)
          AND coalesce(a.policy->>'endsOn','9999-12-31')>=${today} AND coalesce(b.policy->>'endsOn','9999-12-31')>=${today}
      ) SELECT * FROM signals ORDER BY priority, type, subject LIMIT 50
    `),
  ]);
  const signals = [...activity.rows];
  const byEmployee = new Map<number, typeof targets>();
  for (const target of targets) if (target.periodStart >= from && target.periodEnd <= to && target.periodEnd < today && target.achievementPercent !== null) {
    const rows = byEmployee.get(target.userId) ?? [];
    rows.push(target);
    byEmployee.set(target.userId, rows);
  }
  for (const history of byEmployee.values()) {
    const latest = history.toSorted((left, right) => right.periodEnd.localeCompare(left.periodEnd)).slice(0, 3);
    if (latest.length < 3) continue;
    const scores = latest.map((target) => target.achievementPercent!);
    const high = scores.every((score) => score >= 120);
    if (!high && !scores.every((score) => score < 60)) continue;
    signals.push({ type: high ? "targets_exceeded" : "targets_missed", subject: latest[0]!.userName,
      evidence: "Three completed target periods", current: scores.map((value) => `${value}%`).join(", "),
      suggestion: "Review target levels alongside location and assignment changes.", priority: "review", sufficiency: "Three completed periods" });
  }
  return signals.map((signal) => ({ ...signal, from, to, status: "review", estimatedImpact: null }));
}
