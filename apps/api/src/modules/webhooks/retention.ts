import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";

function days(key: string, fallback: number, min: number) {
  const n = Number(process.env[key]);
  return Number.isInteger(n) && n >= min && n <= 3650 ? n : fallback;
}
export async function webhookRetention() {
  const payload = days("WEBHOOK_PAYLOAD_DAYS", 30, 1);
  const attempts = Math.max(payload, days("WEBHOOK_ATTEMPT_DAYS", 90, 1));
  const history = Math.max(attempts, days("WEBHOOK_HISTORY_DAYS", 365, 31));
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`update webhook_endpoints set retired_key=null,retire_at=null where retire_at<=now()`,
    );
    await tx.execute(
      sql`update webhook_endpoints set staged_key=null,staged_verified=null,staged_at=null,revision=revision+1 where staged_key is not null and staged_at<now()-interval '7 days'`,
    );
    await tx.execute(sql`update webhook_deliveries set payload=jsonb_build_object('test',coalesce(payload->>'test'='true',false)), redacted_at=now(),"lastError"=null where id in
 (select id from webhook_deliveries where status<>'pending' and redacted_at is null and created_at<now()-make_interval(days=>${payload}) order by created_at limit 5000 for update skip locked)`);
    await tx.execute(
      sql`delete from webhook_delivery_attempts where id in (select id from webhook_delivery_attempts where finished_at<now()-make_interval(days=>${attempts}) limit 10000)`,
    );
    await tx.execute(
      sql`delete from webhook_deliveries where id in (select id from webhook_deliveries where status<>'pending' and created_at<now()-make_interval(days=>${history}) limit 5000 for update skip locked)`,
    );
    await tx.execute(
      sql`delete from webhook_events where (business_id,id) in (select business_id,id from webhook_events e where occurred_at<now()-make_interval(days=>${history}) and not exists(select 1 from webhook_deliveries d where d.business_id=e.business_id and d.event_id=e.id) limit 5000)`,
    );
  });
}
