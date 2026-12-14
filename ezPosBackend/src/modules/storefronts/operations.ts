import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { notifyInTx } from "../../services/notifications.js";
import { queue } from "../commerce/storefrontOperations.js";

// Aggregate request counters contain no identity, cart, URL, coupon or provider details.
export async function checkoutMetric(
  store: number,
  method: "pickup" | "cod" | "sslcommerz",
  outcome: "accepted" | "changed" | "rejected" | "error",
) {
  try {
    await db.execute(sql`insert into storefront_checkout_counts(storefront_id,hour_start,method,outcome)
 values(${store},date_trunc('hour',now()),${method},${outcome})
 on conflict(storefront_id,hour_start,method,outcome) do update set attempts=storefront_checkout_counts.attempts+1`);
  } catch {
    console.warn("storefront.metrics.write_failed", { store, method, outcome });
  }
}

export async function monitor(b: number, id: number) {
  const issues = queue(b, null, undefined, id);
  const [health] = (
    await db.execute<{
      overdue: number;
      money: number;
      courier: number;
      dispatch: number;
      notices: number;
      payouts: number;
      untracked: number;
      orders: number;
    }>(sql`
 with cohort as (select id,created_at,status,fulfillment_status,pickup_storefront_id,storefront_session from sales
 where business_id=${b} and channel='custom_storefront' and origin_storefront_id=${id}),
 issues as (${issues})
 select
 (select count(distinct sh.sale_id)::int from sale_shipments sh join cohort s on s.id=sh.sale_id
 where sh.business_id=${b} and s.status='completed' and sh.courier_provider='steadfast'
 and (sh.courier_booking_state='review' or (sh.courier_booking_state='booking'
 and coalesce(sh.courier_booking_at,sh.updated_at)<now()-interval '10 minutes'))) courier,
 (select count(*)::int from issues where kind='stale_hold') overdue,
 (select count(distinct id)::int from issues where kind in ('capture_review','paid_unconfirmed','failed_reversal','totals_mismatch')) money,
 (select count(*)::int from cohort where status='completed' and pickup_storefront_id is null
 and fulfillment_status in ('confirmed','processing','packed','ready_to_ship','unfulfilled') and created_at<now()-interval '24 hours') dispatch,
 (select count(*)::int from storefront_notices n join cohort s on s.id=n.sale_id
 left join comm_messages cm on cm.entity_id=n.id and cm.entity_type='storefront_notice' and cm.business_id=n.business_id
 where n.business_id=${b} and n.created_at>=now()-interval '7 days' and
 (cm.status='failed' or (n.handled_at is null and n.created_at<now()-interval '30 minutes')
 or (cm.id is null and n.handled_at is not null and n.outcome is distinct from 'sent'))) notices,
 (select count(distinct t.sale_id)::int from storefront_statements t join cohort s on s.id=t.sale_id
 where t.business_id=${b} and (t.state<>'matched' or abs(t.collected-t.charges-t.returned-t.paid)>0.005)) payouts,
 count(*) filter(where storefront_session is null)::int untracked,count(*)::int orders
 from cohort where created_at>=now()-interval '24 hours'`)
  ).rows;
  if (!health) throw Error("Store operations unavailable");
  const methods = (
    await db.execute<{
      method: string;
      attempts: number;
      accepted: number;
      changed: number;
      errors: number;
      placed: number;
      completed: number;
    }>(sql`
 with counts as (select method,sum(attempts)::int attempts,
 coalesce(sum(attempts) filter(where outcome='accepted'),0)::int accepted,
 coalesce(sum(attempts) filter(where outcome='changed'),0)::int changed,
 coalesce(sum(attempts) filter(where outcome='error'),0)::int errors
 from storefront_checkout_counts where storefront_id=${id} and hour_start>=date_trunc('hour',now())-interval '23 hours' group by method),
 orders as (select case when pickup_storefront_id is not null then 'pickup' when gateway_expires_at is not null
 or exists(select 1 from online_order_payments p where p.sale_id=s.id) then 'sslcommerz' else 'cod' end as method,
 count(*)::int placed,count(*) filter(where status in ('completed','refunded'))::int completed
 from sales s where business_id=${b} and origin_storefront_id=${id} and channel='custom_storefront'
 and created_at>=date_trunc('hour',now())-interval '23 hours' group by 1)
 select method,coalesce(attempts,0) attempts,coalesce(accepted,0) accepted,coalesce(changed,0) changed,
 coalesce(errors,0) errors,coalesce(placed,0) placed,coalesce(completed,0) completed
 from counts full join orders using(method) order by method`)
  ).rows;
  const alerts: string[] = [];
  for (const k of ["money", "courier", "overdue", "dispatch", "notices", "payouts"] as const)
    if (health[k]) alerts.push(k);
  if (methods.some((r) => r.errors >= 3 || (r.attempts >= 10 && r.accepted === 0)))
    alerts.push("checkout");
  return { ...health, methods, alerts };
}

export async function storeAlerts(onlyStore?: number) {
  await db.execute(
    sql`delete from storefront_checkout_counts where hour_start<now()-interval '31 days'`,
  );
  const stores = (
    await db.execute<{ id: number; business_id: number; user_id: number }>(sql`
 select f.id,f.business_id,m.user_id from storefronts f join businesses b on b.id=f.business_id
 join business_memberships m on m.business_id=b.id join roles r on r.id=m.role_id join users u on u.id=m.user_id
 where (${onlyStore ?? null}::int is null or f.id=${onlyStore ?? null}) and b.status='active' and m.status='active' and u.is_active and r.slug='owner'
 and (f.status='published' or exists(select 1 from sales s where s.origin_storefront_id=f.id and s.status in ('pending','completed')))`)
  ).rows;
  for (const row of stores) {
    try {
      const state = await monitor(row.business_id, row.id);
      for (const alert of state.alerts)
        await notifyInTx(db, {
          businessId: row.business_id,
          recipientUserId: row.user_id,
          kind: "system",
          severity: alert === "money" ? "critical" : "warning",
          title: "Store #" + row.id + " needs review",
          body: "Open Online Store → Operations to review " + alert + ".",
          payload: { storefrontId: row.id, alert },
          dedupeKey: "store-health:" + row.id + ":" + row.user_id + ":" + alert,
        });
    } catch {
      console.error("storefront.alert_failed", { store: row.id });
    }
  }
}
