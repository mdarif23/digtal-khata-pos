// Read-only operational inventory. Exit 2 means an environment prerequisite is missing.
// A successful check does not replace per-store readiness, provider or settlement sign-off.
import "dotenv/config";
import pg from "pg";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { fileURLToPath } from "node:url";

if (!process.env.DATABASE_URL) throw Error("DATABASE_URL is required");
const db = new pg.Client({connectionString:process.env.DATABASE_URL, connectionTimeoutMillis:5000});
const migrations=readMigrationFiles({migrationsFolder:fileURLToPath(new URL("../drizzle/",import.meta.url))});
const blockers=[];
await db.connect();
try {
 await db.query("begin read only");
 await db.query("set local statement_timeout='10s'");
 const journal=(await db.query("select created_at,hash from drizzle.__drizzle_migrations")).rows;
 const applied=new Map(journal.map(r=>[Number(r.created_at),r.hash]));
 const pending=migrations.filter(m=>!applied.has(m.folderMillis)).length;
 const changed=migrations.slice(215).filter(m=>applied.has(m.folderMillis)&&applied.get(m.folderMillis)!==m.hash).length;
 console.log({expected:migrations.length,applied:applied.size,pending,changedSince0215:changed});
 if(pending||changed||applied.size!==migrations.length||journal.length!==applied.size)blockers.push("Check migration journal and version compatibility");
 if(!pending){
 const {rows:[r]}=await db.query(`
 select
 (select count(*)::int from subscription_plans where is_active and features->>'hostedStorefront'='true') as hosting_plans,
 (select count(distinct s.business_id)::int from subscriptions s join subscription_plans p on p.id=s.plan_id
  where p.is_active and p.features->>'hostedStorefront'='true' and s.status::text in ('active','trialing') and s.current_period_end>now()) as candidate_businesses,
 (select count(*)::int from storefronts) stores,
 (select count(*)::int from storefronts where status='published') published,
 (select count(*)::int from storefronts f where f.status='published' and not exists(
 select 1 from business_memberships m join roles r on m.role_id=r.id join users u on u.id=m.user_id
 where m.business_id=f.business_id and m.status='active' and u.is_active and r.slug='owner')) as missing_owner,
 (select count(*)::int from sales where channel='custom_storefront' and origin_storefront_id is null) unattributed,
 (select count(*)::int from storefront_conversions where status in ('failed','unconfigured','uncertain') or (status='claimed' and updated_at<now()-interval '30 minutes')) conversion_review,
 (select count(*)::int from storefront_statements where sale_id is null) as unassigned_statements`);
 console.log(r);
 if(!r.hosting_plans)blockers.push("No active hosting plan");
 if(!r.candidate_businesses)blockers.push("No active or trialing business on a current hosting plan");
 if(!r.published)blockers.push("No published store for qualification");
 if(r.missing_owner)blockers.push("Published stores missing an active owner");
 if(r.unassigned_statements)blockers.push("Review unmatched courier statements");
 }
 if(process.env.JOBS_ENABLED==="false")blockers.push("Confirm scheduler ownership on a separate worker");
 console.log("Prerequisites requiring review",blockers);
 if(blockers.length)process.exitCode=2;
}finally{
 await db.query("rollback");
 await db.end();
}