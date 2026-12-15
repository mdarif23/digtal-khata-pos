import { db } from "../../db/schema/index.js";
import { sql } from "drizzle-orm";
import { queueAndSend } from "../../services/comms.js";
import { offers, purchasePaths } from "./sellability.js";
import { growth } from "./growth.js";

type Paid = {
  sale_id: number;
  storefront_id: number;
  event_id: string;
  storefront_session: string;
  final_total: string;
  destination: string;
};
async function publish(row: Paid) {
  const id = row.storefront_id;
  const value = Number(row.final_total);
  const post = async (url: string, body: unknown) => {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    return r.ok ? "submitted" : "failed";
  };
  if (row.destination === "ga") {
    const mid = process.env["STOREFRONT_GA_" + id],
      secret = process.env["STOREFRONT_GA_SECRET_" + id];
    if (!mid || !secret) return "unconfigured";
    const q = new URLSearchParams({ measurement_id: mid, api_secret: secret });
    return post("https://www.google-analytics.com/mp/collect?" + q, {
      client_id: row.storefront_session,
      events: [{ name: "purchase", params: { transaction_id: row.event_id, currency: "BDT", value } }],
    });
  }
  const pixel = process.env["STOREFRONT_PIXEL_" + id],
    token = process.env["STOREFRONT_META_TOKEN_" + id],
    version = process.env.STOREFRONT_GRAPH_VERSION;
  if (!pixel || !/^\d+$/.test(pixel) || !token || !version || !/^v\d+\.\d+$/.test(version))
    return "unconfigured";
  const { createHash } = await import("node:crypto");
  return post("https://graph.facebook.com/" + version + "/" + pixel + "/events", {
    access_token: token,
    data: [
      {
        event_name: "Purchase",
        event_time: Math.floor(Date.now() / 1000),
        event_id: row.event_id,
        action_source: "website",
        user_data: { external_id: [createHash("sha256").update(row.storefront_session).digest("hex")] },
        custom_data: { value, currency: "BDT" },
      },
    ],
  });
}
// Purchases are emitted only by the server. A permanent claim is safer than
// replaying an ambiguous network response to an advertising destination.
export async function conversions() {
  const rows = (
    await db.execute<Paid>(sql`
 select a.sale_id,a.storefront_id,a.event_id,s.storefront_session,s.final_total,d.destination
 from storefront_attribution a join sales s on s.id=a.sale_id and s.origin_storefront_id=a.storefront_id
 join storefronts f on f.id=a.storefront_id join storefront_growth g on g.storefront_id=f.id
 cross join (values ('ga'),('capi')) d(destination)
 where a.ads_consent and s.storefront_session is not null and s.status='completed' and s.payment_status='paid'
 and f.analytics_enabled and f.status='published' and g.settings->>d.destination='true' and a.created_at>=g.updated_at
 and not exists(select 1 from storefront_conversions c where c.sale_id=a.sale_id and c.destination=d.destination)
 order by a.sale_id limit 50`)
  ).rows;
  for (const r of rows) {
    const cfg = await growth(r.storefront_id);
    const claim =
      await db.execute(sql`insert into storefront_conversions(sale_id,destination,status,attempts)
 select ${r.sale_id},${r.destination},'claimed',1 from storefronts f join storefront_growth g on g.storefront_id=f.id
 where f.id=${r.storefront_id} and f.analytics_enabled and f.status='published' and g.settings->>${r.destination}='true' and (g.settings->>'test')::boolean=${cfg.test}
 on conflict do nothing returning sale_id`);
    if (!claim.rows.length) continue;
    const outcome =
      cfg.test || process.env.NODE_ENV !== "production"
        ? "test"
        : await publish(r).catch(() => "uncertain");
    await db.execute(
      sql`update storefront_conversions set status=${outcome},updated_at=now() where sale_id=${r.sale_id} and destination=${r.destination}`,
    );
  }
}

export async function retention() {
  const rows = (
    await db.execute<{
      shopper_id: number;
      storefront_id: number;
      business_id: number;
      customer_id: number;
      email: string;
      alerts: number[];
      name: string;
      subdomain: string;
      recover: boolean;
    }>(sql`
 select m.shopper_id,m.storefront_id,f.business_id,l.customer_id,u.email,f.name,f.subdomain,m.alerts,
 (g.settings->>'recovery'='true' and m.recovery and m.checkout_at between now()-interval '48 hours' and now()-interval '60 minutes'
 and (m.reminded_at is null or m.reminded_at<now()-interval '7 days')) recover
 from storefront_members m join shoppers u on u.id=m.shopper_id and u.storefront_id=m.storefront_id
 join storefronts f on f.id=m.storefront_id join storefront_growth g on g.storefront_id=f.id
 join crm_shopper_links l on l.shopper_id=u.id and l.business_id=f.business_id
 join customers c on c.id=l.customer_id and c.business_id=l.business_id
 where f.status='published' and f.shopper_accounts_enabled and u.status='active' and c.marketing_opt_in and lower(c.email)=lower(u.email)
 and ((m.recovery and m.checkout_at between now()-interval '48 hours' and now()-interval '60 minutes' and g.settings->>'recovery'='true') or (cardinality(m.alerts)>0 and g.settings->>'alerts'='true'))
 order by recover desc,random() limit 100`)
  ).rows;
  for (const r of rows) {
    const base = "https://" + r.subdomain + "." + (process.env.STOREFRONT_BASE_DOMAIN || "ezpos.store");
    const send = async (key: string, body: string) =>
      queueAndSend({
        businessId: r.business_id,
        customerId: r.customer_id,
        recipient: r.email,
        channel: "email",
        messageClass: "marketing",
        templateKey: key,
        entityType: "storefront_member",
        entityId: r.shopper_id,
        variables: {},
        serviceBody: r.name + " · " + body + " · Manage alerts " + base + "/account",
      });
    if (r.recover) {
      const result =
        await db.execute(sql`update storefront_members m set reminded_at=now(),checkout_at=null where shopper_id=${r.shopper_id} and recovery
 and checkout_at between now()-interval '48 hours' and now()-interval '60 minutes'
 and (reminded_at is null or reminded_at<now()-interval '7 days')
 and not exists(select 1 from sales s where s.shopper_id=m.shopper_id and s.origin_storefront_id=m.storefront_id and s.created_at>=m.checkout_at)
 returning shopper_id`);
      if (result.rows.length)
        await send("checkout_recovery", "Continue checkout on the same device " + base + "/cart");
    }
    if (r.alerts.length && (await growth(r.storefront_id)).alerts) {
      const options = await offers(await purchasePaths(r.storefront_id), { productIds: r.alerts });
      const item = [...options.values()].find((o) => !o.reason && o.stock > 0);
      if (item) {
        const result = await db.execute(
          sql`update storefront_members set alerts=array_remove(alerts,${item.productId}::int) where shopper_id=${r.shopper_id} and ${item.productId}=any(alerts) returning shopper_id`,
        );
        if (result.rows.length)
          await send("stock_alert", "Back in stock " + base + "/products/" + item.productId);
      }
    }
  }
}
