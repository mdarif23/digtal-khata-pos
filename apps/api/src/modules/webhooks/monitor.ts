import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { notifyInTx } from "../../services/notifications.js";
import { sendEmail } from "../../services/email/email.service.js";

export async function monitorWebhooks() {
  await db.execute(
    sql`insert into webhook_monitor(endpoint_id) select id from webhook_endpoints where status<>'archived' on conflict do nothing`,
  );
  // Each update claims the next check. Reconciliation reads the journal, never source balances.
  const endpoints = await db.execute<{
    id: number;
    business: number;
    threshold: number;
    email: boolean;
    digest: string;
    incident: string | null;
    daily: boolean;
    report: boolean;
  }>(sql`
 with due as (select m.endpoint_id, e.business_id, (m.reconciled is null or m.reconciled::date<current_date) as daily,
 (m.digest<>'off' and m.next_report<=now()) as report
 from webhook_monitor m join webhook_endpoints e on e.id=m.endpoint_id where e.status<>'archived'
 and (m.checked is null or m.checked<now()-interval '4 minutes') order by m.checked nulls first limit 2000 for update of m skip locked)
 update webhook_monitor m set checked=now() from due where m.endpoint_id=due.endpoint_id returning m.endpoint_id as id,due.business_id as business,m.threshold,m.email,m.digest,m.incident,due.daily,due.report`);
  for (const e of endpoints.rows) {
    try {
      const state = (
        await db.execute<{
          problem: string | null;
        }>(sql`with recent as (select * from webhook_deliveries where endpoint_id=${e.id} and business_id=${e.business} and status in ('failed','delivered','pending') and payload->>'test' is distinct from 'true' and created_at>now()-interval '24 hours' order by id desc limit ${e.threshold})
 select case
 when exists(select 1 from webhook_deliveries where endpoint_id=${e.id} and status='pending' and next_attempt_at<now()-interval '5 minutes') then 'Delivery backlog'
 when exists(select 1 from recent where "lastError" like 'Signing key%') then 'Signing key unavailable'
 when count(*) filter(where response_status in (401,403))>=2 then 'Check receiver credentials'
 when count(*) filter(where status='failed')>=${e.threshold} then 'Repeated failures'
 when count(*)>=${e.threshold} and count(*) filter(where status='failed')*2>=count(*) then 'High failure rate'
 when exists(select 1 from recent where status='pending') and not exists(select 1 from webhook_worker_status where heartbeat>now()-interval '2 minutes') then 'Worker unavailable'
 end as problem from recent`)
      ).rows[0]!;
      if (e.daily)
        await db.execute(sql`update webhook_monitor set reconciled=now(),discrepancies=(select jsonb_build_object(
 'failed',count(*) filter(where d.status='failed'),'expiredLeases',count(*) filter(where lease_until<now()),
 'missingJournal',count(*) filter(where j.id is null),'duplicates',count(*)-count(distinct d.event_id),
 'inactivePending',count(*) filter(where d.status='pending' and w.status not in ('active','verifying')),
 'failedReplays',count(*) filter(where d.status='failed' and replay_count>0),'overdue',count(*) filter(where d.status='pending' and next_attempt_at<now()-interval '5 minutes'))
 from webhook_deliveries d join webhook_endpoints w on w.id=d.endpoint_id left join webhook_events j on j.business_id=d.business_id and j.id=d.event_id where d.endpoint_id=${e.id} and d.business_id=${e.business} and d.payload->>'test' is distinct from 'true')
 where endpoint_id=${e.id}`);
      if (!e.report && e.incident === state.problem) continue;
      const recipients = await db.execute<{ id: number; email: string | null }>(
        sql`select u.id,case when u.email_verified_at is not null then u.email end email from business_memberships m join users u on u.id=m.user_id join roles r on r.id=m.role_id where r.slug='owner' and r.is_system and m.business_id=${e.business} and m.status='active' and u.is_active`,
      );
      const messages: string[] = [];
      if (e.incident !== state.problem) messages.push(state.problem ?? "Delivery warning cleared");
      if (e.report) {
        const days = e.digest === "weekly" ? 7 : 1;
        const counts = (
          await db.execute(
            sql`select count(*) filter(where status='delivered') as ok,count(*) filter(where status='failed') as failed,count(*) filter(where status='pending') as pending from webhook_deliveries where endpoint_id=${e.id} and created_at>now()-make_interval(days=>${days}) and payload->>'test' is distinct from 'true'`,
          )
        ).rows[0]!;
        messages.push(
          e.digest +
            " report · " +
            counts.ok +
            " delivered, " +
            counts.failed +
            " failed, " +
            counts.pending +
            " pending",
        );
      }
      for (const user of recipients.rows)
        for (const msg of messages) {
          const title = "Webhook #" + e.id,
            body = title + " · " + msg;
          const notice = await notifyInTx(db, {
            businessId: e.business,
            recipientUserId: user.id,
            kind: state.problem ? "integration_failure" : "system",
            severity: state.problem ? "warning" : "info",
            title,
            body,
            dedupeKey: "wh:" + e.id + ":" + user.id + ":" + msg.slice(0, 32),
          });
          if (notice && e.email && user.email)
            await sendEmail({ to: user.email, subject: title, text: body, html: "<p>" + body + "</p>" });
        }
      await db.execute(
        sql`update webhook_monitor set incident=${state.problem}, next_report=case when ${e.report} then now()+make_interval(days=>${e.digest === "weekly" ? 7 : 1}) else next_report end where endpoint_id=${e.id}`,
      );
    } catch {
      console.error("Webhook monitor interrupted", e.id);
    }
  }
}
