import { Resolver } from "node:dns/promises";
import { readFileSync } from "node:fs";
/**
 * Hosted storefront platform (website platform stage 1) — integration tests:
 * storefront lifecycle (create → draft → publish → versions → restore),
 * subdomain rules, entitlement/limit gates, custom-domain flow, TLS-ask
 * policy, tenant isolation, pages, product visibility, zones, payment
 * methods and media upload policy — against a REAL PostgreSQL database.
 * Double-guarded like the other suites.
 *
 * Plain `npm test` NEVER runs this file.
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ensureTestTrial } from "./paid-plan-fixture.js";

// Object storage env must be set BEFORE env.ts is evaluated (this suite is
// the only process importing it), so the presign path is exercised. The
// suite registers many owners in one run — lift the auth rate limit too.
process.env.AUTH_RATE_LIMIT_MAX = "10000";
process.env.REFRESH_RATE_LIMIT_MAX = "10000";
process.env.S3_ACCESS_KEY_ID = "it-access-key";
process.env.S3_SECRET_ACCESS_KEY = "it-secret-key";
process.env.S3_ENDPOINT = "http://127.0.0.1:9"; // nothing listens here
process.env.S3_BUCKET = "ezpos-media-test";
process.env.S3_MEDIA_BROWSER_ENDPOINT="https://cdn.example.test";
process.env.S3_PUBLIC_BASE_URL="https://cdn.example.test/ezpos-media-test";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("storefront platform integration", { skip: !runIntegration }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";
  let pg: import("pg").Client | null = null;
  let internalToken = "";

  before(async () => {
    const { default: pgDefault } = await import("pg");
    const client = new pgDefault.Client({
      connectionString: process.env.DATABASE_URL,
    });
    await client.connect();
    const db = await client.query("SELECT current_database() AS db");
    if (db.rows[0]?.db !== "ezpos_test") {
      await client.end();
      throw new Error(
        `SAFETY ABORT: connected to "${db.rows[0]?.db}" — integration tests may only run against ezpos_test.`,
      );
    }
    pg = client;
    await ensureTestTrial(client);

    // Hosted checkout only accepts the mock gateway in a test process.
    // Set both before loading the application and its payment configuration.
    process.env.NODE_ENV = "test";
    process.env.PAYMENT_PROVIDER = "mock";

    // Persistent test DB: clear leftovers from earlier runs so the suite is
    // idempotent (subdomains/domains are globally unique). Businesses from
    // earlier runs stay (RESTRICT FKs) — only platform rows are removed.
    await client.query("DELETE FROM subscriptions WHERE business_id IN (SELECT id FROM businesses WHERE name LIKE 'SFP %')");
    await client.query("DELETE FROM subscription_plans WHERE slug LIKE 'sfp-plan-%'");
    // Retain referenced fixture stores and their sales while freeing the test subdomains.
    await client.query(`UPDATE storefronts f SET status='archived',subdomain='retired-sfp-' || f.id
      WHERE f.subdomain LIKE 'sfp-%' AND EXISTS (SELECT 1 FROM sales s WHERE s.origin_storefront_id=f.id)`);
    await client.query("DELETE FROM storefronts WHERE subdomain LIKE 'sfp-%'");
    await client.query(
      "DELETE FROM storefront_domains WHERE domain LIKE '%.example.test' OR domain LIKE 'sfp-%'",
    );
    await client.query("DELETE FROM storefront_media");

    const { ensureRbacSeed } = await import("../rbac/seed.js");
    await ensureRbacSeed();
    const { env } = await import("../config/env.js");
    internalToken = env.internalApiToken;

    const { buildApp } = await import("../app.js");
    const app = buildApp();
    server = app.listen(0);
    const address = server.address() as import("node:net").AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    server?.close();
    await pg?.end();
    pg = null;
  });

  let counter = 0;
  const uniqueEmail = () =>
    `sfp-${Date.now()}-${(counter += 1)}@example.test`;

  interface Ctx {
    token: string;
    businessId: number;
    userId: number;
    email: string;
  }

  async function api(
    ctx: Ctx,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: any }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ctx.token}`,
        "X-Business-Id": String(ctx.businessId),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed };
  }

  async function createOwnerCtx(businessName: string): Promise<Ctx> {
    const email = uniqueEmail();
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "Storefront Platform Test",
        email,
        password: "strong-password-123",
      }),
    });
    assert.equal(reg.status, 201);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    const loginBody = (await login.json()) as {
      accessToken: string;
      user: { id: number };
    };
    const biz = await fetch(`${baseUrl}/api/businesses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${loginBody.accessToken}`,
      },
      body: JSON.stringify({ name: businessName }),
    });
    assert.equal(biz.status, 201);
    const bizBody = (await biz.json()) as { business: { id: number } };
    return {
      token: loginBody.accessToken,
      businessId: bizBody.business.id,
      userId: loginBody.user.id,
      email,
    };
  }

  /** Dedicated plan with exact features/limits for the business's subscription. */
  async function setBusinessPlan(
    businessId: number,
    plan: {
      limits?: Record<string, number> | null;
      features?: Record<string, boolean> | null;
    },
  ): Promise<void> {
    counter += 1;
    const slug = `sfp-plan-${Date.now()}-${counter}`;
    const created = await pg!.query(
      `INSERT INTO subscription_plans (name, slug, interval, price, currency, limits, features, is_active)
       VALUES ($1, $2, 'monthly', 500, 'BDT', $3::jsonb, $4::jsonb, true) RETURNING id`,
      [
        `SFP plan ${counter}`,
        slug,
        plan.limits ? JSON.stringify(plan.limits) : null,
        plan.features ? JSON.stringify(plan.features) : null,
      ],
    );
    await pg!.query(
      `UPDATE subscriptions SET plan_id = $1, status = 'active', current_period_end = now() + interval '30 days'
       WHERE business_id = $2 AND status IN ('trialing','active','past_due')`,
      [created.rows[0]!.id, businessId],
    );
  }

  function internalApi(
    method: string,
    path: string,
    token?: string,payload?:unknown,
  ): Promise<{ status: number; body: any; text: string }> {
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: token ? { "x-internal-token": token,"Content-Type":"application/json" } : {},...(payload?{body:JSON.stringify(payload)}:{}),
    }).then(async (res) => {
      const text = await res.text();
      return {
        status: res.status,
        text,
        body: text ? JSON.parse(text) : null,
      };
    });
  }

  async function stockedProduct(businessId:number) {
    const variant = await seedVariantWithStock(businessId,10);
    return Number((await pg!.query("select product_id from product_variants where id=$1",[variant])).rows[0].product_id);
  }
  async function prepareStore(owner:Ctx,id:number) {
    const root = "/api/businesses/"+owner.businessId;
    await api(owner,"PATCH",root+"/mode",{mode:"omnichannel"});
    const path = root+"/storefronts/"+id;
    await api(owner,"PUT",path+"/payment-methods",{methods:[{method:"cod",enabled:true}]});
    const productId = await stockedProduct(owner.businessId);
    assert.equal((await api(owner,"PUT",path+"/products/"+productId,{published:true})).status,200);
    assert.equal((await api(owner,"POST",path+"/delivery-zones",{name:"Dhaka",areas:["Dhaka"],rate:60})).status,201);
  }

  async function seedProduct(businessId: number): Promise<number> {
    counter += 1;
    const product = await pg!.query(
      `INSERT INTO products (business_id, name, description, product_type, tracking_type, status)
       VALUES ($1, $2, 'Platform test product', 'physical', 'none', 'active') RETURNING id`,
      [businessId, `SFP Product ${counter}`],
    );
    return product.rows[0]!.id as number;
  }

  // -----------------------------------------------------------------------
  // Storefront lifecycle
  // -----------------------------------------------------------------------

  it("requires authentication and plan feature", async () => {
    const res = await fetch(`${baseUrl}/api/businesses/1/storefronts`);
    assert.equal(res.status, 401);

    const owner = await createOwnerCtx("SFP No Feature Co");
    await setBusinessPlan(owner.businessId, { features: { multiLocation: true } });
    const denied = await api(owner, "POST", `/api/businesses/${owner.businessId}/storefronts`, {
      name: "No feature store",
      themeId: "aura-fashion",
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.body?.code, "FEATURE_NOT_IN_PLAN");
  });

  it("creates a storefront with theme defaults, auto subdomain and a verified subdomain row", async () => {
    const owner = await createOwnerCtx("SFP Create Co");
    await setBusinessPlan(owner.businessId, {
      features: { hostedStorefront: true },
    });

    const res = await api(owner, "POST", `/api/businesses/${owner.businessId}/storefronts`, {
      name: "Main Shop",
      themeId: "aura-fashion",
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.data.status, "draft");
    assert.match(res.body.data.subdomain, /^sfp-create-co(-\d+)?$/);
    assert.equal(res.body.data.themeId, "aura-fashion");
    // Theme defaults must parse (announced sections exist).
    const config = res.body.data.draftConfig;
    assert.ok(Array.isArray(config.sections) && config.sections.length >= 3);

    const detail = await api(
      owner,
      "GET",
      `/api/businesses/${owner.businessId}/storefronts/${res.body.data.id}`,
    );
    assert.equal(detail.status, 200);
    const subdomainRow = detail.body.data.domains.find(
      (d: any) => d.kind === "subdomain",
    );
    assert.ok(subdomainRow);
    assert.equal(subdomainRow.status, "verified");
    assert.equal(subdomainRow.isPrimary, true);

    // Storefront URL is exposed as subdomain + base domain shape.
    assert.match(`${res.body.data.subdomain}.ezpos.store`, /\.ezpos\.store$/);
  });

  it("rejects reserved/duplicate subdomains and enforces maxStorefronts", async () => {
    const owner = await createOwnerCtx("SFP Subdomain Co");
    await setBusinessPlan(owner.businessId, {
      features: { hostedStorefront: true },
      limits: { maxStorefronts: 1 },
    });

    const reserved = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts`,
      { name: "Bad", themeId: "aura-fashion", subdomain: "www" },
    );
    assert.equal(reserved.status, 400);

    const first = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts`,
      { name: "First", themeId: "cornerstone-general", subdomain: "sfp-unique-shop" },
    );
    assert.equal(first.status, 201);

    const duplicate = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts`,
      { name: "Dup", themeId: "aura-fashion", subdomain: "sfp-unique-shop" },
    );
    assert.equal(duplicate.status, 409);

    const overLimit = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts`,
      { name: "Second", themeId: "aura-fashion", subdomain: "sfp-second-shop" },
    );
    assert.equal(overLimit.status, 403);
    assert.equal(overLimit.body?.code, "PLAN_LIMIT_REACHED");
  });

  it("publishes versioned snapshots, keeps drafts off the live config, restores old versions", async () => {
    const owner = await createOwnerCtx("SFP Publish Co");
    await setBusinessPlan(owner.businessId, { features: { hostedStorefront: true } });
    const created = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts`,
      { name: "Publish Shop", themeId: "volt-electronics" },
    );
    const sfId = created.body.data.id as number;

    // Draft edit before publish.
    const draftPatch = await api(
      owner,
      "PATCH",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/draft-config`,
      {
        draftConfig: {
          tokens: { primaryColor: "#123456" },
          sections: [
            {
              id: "hero-1",
              type: "hero",
              props: { heading: "Draft heading", align: "left", overlayOpacity: 0 },
            },
          ],
        },
      },
    );
    assert.equal(draftPatch.status, 200);

    // Invalid config is rejected with a field message.
    const invalid = await api(
      owner,
      "PATCH",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/draft-config`,
      { draftConfig: { tokens: { primaryColor: "not-a-color" } } },
    );
    assert.equal(invalid.status, 400);

    await prepareStore(owner,sfId);
    const publish1 = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/publish`,
    );
    assert.equal(publish1.status, 200);
    assert.equal(publish1.body.data.versionNumber, 1);

    const publish2 = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/publish`,
    );
    assert.equal(publish2.body.data.versionNumber, 2);

    const versions = await api(
      owner,
      "GET",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/versions`,
    );
    assert.equal(versions.status, 200);
    assert.equal(versions.body.data.length, 2);

    const restore = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/versions/${versions.body.data[1].id}/restore`,
    );
    assert.equal(restore.status, 200);
    assert.equal(restore.body.data.versionNumber, 3);

    // Publish-time validation: corrupt the draft via SQL, expect 400.
    await pg!.query(
      `UPDATE storefronts SET draft_config = '{"tokens":{"primaryColor":"nope"}}'::jsonb WHERE id = $1`,
      [sfId],
    );
    const badPublish = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/publish`,
    );
    assert.equal(badPublish.status, 400);
  });

  it("unpublishes and archives", async () => {
    const owner = await createOwnerCtx("SFP Lifecycle Co");
    await setBusinessPlan(owner.businessId, { features: { hostedStorefront: true } });
    const created = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts`,
      { name: "Cycle Shop", themeId: "cornerstone-general" },
    );
    const sfId = created.body.data.id as number;
    await prepareStore(owner,sfId);
    await api(owner, "POST", `/api/businesses/${owner.businessId}/storefronts/${sfId}/publish`);

    const unpublish = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/unpublish`,
    );
    assert.equal(unpublish.status, 200);
    const detail = await api(
      owner,
      "GET",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}`,
    );
    assert.equal(detail.body.data.status, "draft");

    const archive = await api(
      owner,
      "DELETE",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}`,
    );
    assert.equal(archive.status, 200);
    const gone = await api(
      owner,
      "GET",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}`,
    );
    assert.equal(gone.status, 404);
  });

  // -----------------------------------------------------------------------
  // Cross-tenant isolation
  // -----------------------------------------------------------------------

  it("isolates storefronts across businesses", async () => {
    const ownerA = await createOwnerCtx("SFP Iso A");
    const ownerB = await createOwnerCtx("SFP Iso B");
    await setBusinessPlan(ownerA.businessId, { features: { hostedStorefront: true } });
    await setBusinessPlan(ownerB.businessId, { features: { hostedStorefront: true } });

    const created = await api(
      ownerA,
      "POST",
      `/api/businesses/${ownerA.businessId}/storefronts`,
      { name: "A shop", themeId: "aura-fashion", subdomain: "sfp-iso-a-shop" },
    );
    const sfId = created.body.data.id as number;

    const crossGet = await api(
      ownerB,
      "GET",
      `/api/businesses/${ownerA.businessId}/storefronts/${sfId}`,
    );
    // B is not a member of A's business — indistinguishable from missing.
    assert.ok([403, 404].includes(crossGet.status));

    // B cannot mutate or publish A's storefront through B's own route path.
    const crossPublish = await api(
      ownerB,
      "POST",
      `/api/businesses/${ownerB.businessId}/storefronts/${sfId}/publish`,
    );
    assert.ok([403, 404].includes(crossPublish.status));

    const crossDomain = await api(
      ownerB,
      "POST",
      `/api/businesses/${ownerB.businessId}/storefronts/${sfId}/domains`,
      { domain: "hijack.example.test" },
    );
    assert.ok([403, 404].includes(crossDomain.status));

    const crossVisibility = await api(
      ownerB,
      "PUT",
      `/api/businesses/${ownerB.businessId}/storefronts/${sfId}/products/1`,
      { published: true },
    );
    assert.ok([403, 404].includes(crossVisibility.status));
  });

  // -----------------------------------------------------------------------
  // Domains + TLS ask
  // -----------------------------------------------------------------------

  it("custom domains: feature gate, pending + token, verification failure recorded, primary rules, removal", async (t) => {
    const owner = await createOwnerCtx("SFP Domains Co");
    await setBusinessPlan(owner.businessId, { features: { hostedStorefront: true } });
    const created = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts`,
      { name: "Domain Shop", themeId: "cornerstone-general", subdomain: "sfp-domain-shop" },
    );
    const sfId = created.body.data.id as number;

    // No storefrontCustomDomains feature yet.
    await setBusinessPlan(owner.businessId, { features: { hostedStorefront: true } });
    const denied = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/domains`,
      { domain: "shop.example.test" },
    );
    assert.equal(denied.status, 403);

    await setBusinessPlan(owner.businessId, {
      features: { hostedStorefront: true, storefrontCustomDomains: true },
      limits: { maxCustomDomains: 2 },
    });

    // Platform subdomains can never be attached as custom domains.
    const baseDomainAttempt = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/domains`,
      { domain: "sfp-hijack.ezpos.store" },
    );
    assert.equal(baseDomainAttempt.status, 400);

    const added = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/domains`,
      { domain: "shop.example.test" },
    );
    assert.equal(added.status, 201);
    assert.equal(added.body.data.status, "pending");
    assert.ok(added.body.data.verificationToken);

    // Duplicate (same tenant) → conflict.
    const duplicate = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/domains`,
      { domain: "shop.example.test" },
    );
    assert.equal(duplicate.status, 409);

    // Keep DNS local. Exercise both proof outcomes through the real verification endpoint.
    let txt="wrong-challenge";
    t.mock.method(Resolver.prototype,"resolveTxt",async (host:string)=>{
      assert.equal(host,"_ezpos-verify.shop.example.test");
      return [[txt.slice(0,4),txt.slice(4)]];
    });
    const verify = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/domains/${added.body.data.id}/verify`,
    );
    assert.equal(verify.status, 200);
    assert.equal(verify.body.data.status, "pending");
    assert.ok(verify.body.data.lastError);

    // Pending domain cannot be primary.
    const primary = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/domains/${added.body.data.id}/make-primary`,
    );
    assert.equal(primary.status, 403);

    // TLS ask refuses the unverified domain.
    const askPending = await internalApi(
      "GET",
      `/api/internal/tls/ask?domain=shop.example.test`,
      internalToken,
    );
    assert.equal(askPending.status, 403);

    // Mark verified via SQL (simulating successful DNS proof).
    await pg!.query(
      `UPDATE storefront_domains SET status = 'verified', verified_at = now() WHERE id = $1`,
      [added.body.data.id],
    );
    const askVerified = await internalApi(
      "GET",
      `/api/internal/tls/ask?domain=shop.example.test`,
      internalToken,
    );
    assert.equal(askVerified.status, 200);

    assert.equal((await api(owner,"POST","/api/businesses/"+owner.businessId+"/storefronts/"+sfId+"/domains/"+added.body.data.id+"/make-primary")).status,403);
    await pg!.query("update storefront_domains set ssl_status='issued' where id=$1",[added.body.data.id]);
    const makePrimary = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/domains/${added.body.data.id}/make-primary`,
    );
    assert.equal(makePrimary.status, 200);

    // Quota: 1 custom domain (maxCustomDomains=2, subdomain row doesn't count).
    const second = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/domains`,
      { domain: "second.example.test" },
    );
    assert.equal(second.status, 201);
    const third = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/domains`,
      { domain: "third.example.test" },
    );
    assert.equal(third.status, 403);
    assert.equal(third.body?.code, "PLAN_LIMIT_REACHED");

    const remove = await api(
      owner,
      "DELETE",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/domains/${added.body.data.id}`,
    );
    assert.equal(remove.status, 200);
  });

  // -----------------------------------------------------------------------
  // Internal resolution
  // -----------------------------------------------------------------------

  it("internal resolve: unknown host unresolved; published host serves snapshot; preview serves draft; token required", async () => {
    const owner = await createOwnerCtx("SFP Resolve Co");
    await setBusinessPlan(owner.businessId, { features: { hostedStorefront: true } });
    const created = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts`,
      { name: "Resolve Shop", themeId: "freshmart-grocery", subdomain: "sfp-resolve-shop" },
    );
    const sfId = created.body.data.id as number;

    // Token enforced.
    const noToken = await internalApi("GET", `/api/internal/storefront/resolve?host=sfp-resolve-shop.ezpos.store`);
    assert.equal(noToken.status, 401);
    const badToken = await internalApi("GET", `/api/internal/storefront/resolve?host=sfp-resolve-shop.ezpos.store`, "wrong-token");
    assert.equal(badToken.status, 401);

    const unresolved = await internalApi(
      "GET",
      `/api/internal/storefront/resolve?host=unknown.ezpos.store`,
      internalToken,
    );
    assert.equal(unresolved.status, 200);
    assert.equal(unresolved.body.data.resolved, false);

    // Publish v1 → resolve returns snapshot config.
    await prepareStore(owner,sfId);
    const published = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/publish`,
    );
    assert.equal(published.status, 200);

    const resolved = await internalApi(
      "GET",
      `/api/internal/storefront/resolve?host=sfp-resolve-shop.ezpos.store`,
      internalToken,
    );
    assert.equal(resolved.status, 200);
    assert.equal(resolved.body.data.resolved, true);
    assert.equal(resolved.body.data.storefront.storefrontId, sfId);
    assert.equal(resolved.body.data.storefront.source, "published");
    assert.equal(resolved.body.data.storefront.publishedVersion, 1);

    // Draft edit must NOT leak into the published payload.
    await api(
      owner,
      "PATCH",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/draft-config`,
      {
        draftConfig: {
          tokens: { primaryColor: "#abcdef" },
          sections: [],
        },
      },
    );
    const afterDraft = await internalApi(
      "GET",
      `/api/internal/storefront/resolve?host=sfp-resolve-shop.ezpos.store`,
      internalToken,
    );
    assert.equal(afterDraft.body.data.storefront.source, "published");
    assert.notDeepEqual(afterDraft.body.data.storefront.config, {
      tokens: { primaryColor: "#abcdef" },
      sections: [],
    });

    // Preview token serves the DRAFT config.
    const preview = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/preview-token`,
    );
    assert.equal(preview.status, 200);
    const previewResolve = await internalApi(
      "GET",
      `/api/internal/storefront/resolve?host=sfp-resolve-shop.ezpos.store&preview=${preview.body.data.token}`,
      internalToken,
    );
    assert.equal(previewResolve.status, 200);
    assert.equal(previewResolve.body.data.storefront.source, "preview");
    assert.equal(previewResolve.body.data.storefront.config.tokens.primaryColor, "#abcdef");

    // Unpublish → live resolution stops.
    await api(owner, "POST", `/api/businesses/${owner.businessId}/storefronts/${sfId}/unpublish`);
    const afterUnpublish = await internalApi(
      "GET",
      `/api/internal/storefront/resolve?host=sfp-resolve-shop.ezpos.store`,
      internalToken,
    );
    assert.equal(afterUnpublish.body.data.resolved, false);
  });

  it("subdomain change validates and detects conflicts", async () => {
    const owner = await createOwnerCtx("SFP Rebase Co");
    await setBusinessPlan(owner.businessId, { features: { hostedStorefront: true } });
    const created = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts`,
      { name: "Rebase Shop", themeId: "cornerstone-general", subdomain: "sfp-rebase-shop" },
    );
    const sfId = created.body.data.id as number;

    const reserved = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/subdomain`,
      { subdomain: "api" },
    );
    assert.equal(reserved.status, 400);

    const conflict = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/subdomain`,
      { subdomain: "sfp-domain-shop" },
    );
    assert.equal(conflict.status, 409);

    const ok = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/${sfId}/subdomain`,
      { subdomain: "sfp-rebase-shop-2" },
    );
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.subdomain, "sfp-rebase-shop-2");
  });

  // -----------------------------------------------------------------------
  // Pages, product visibility, zones, payment methods
  // -----------------------------------------------------------------------

  it("pages: create with structured blocks, duplicate slug conflict, update, delete", async () => {
    const owner = await createOwnerCtx("SFP Pages Co");
    await setBusinessPlan(owner.businessId, { features: { hostedStorefront: true } });
    const created = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts`,
      { name: "Pages Shop", themeId: "cornerstone-general" },
    );
    const sfId = created.body.data.id as number;
    const base = `/api/businesses/${owner.businessId}/storefronts/${sfId}/pages`;

    const createdPage = await api(owner, "POST", base, {
      slug: "about-us",
      title: "About Us",
      blocks: [
        { type: "heading", text: "Our story", level: 2 },
        { type: "paragraph", text: "We sell things." },
      ],
    });
    assert.equal(createdPage.status, 201);

    const duplicate = await api(owner, "POST", base, {
      slug: "about-us",
      title: "Duplicate",
    });
    assert.equal(duplicate.status, 409);

    // Raw blocks with script tags in text are fine — rendering escapes; but
    // unknown block TYPES must be rejected.
    const badBlock = await api(owner, "POST", base, {
      slug: "bad",
      title: "Bad",
      blocks: [{ type: "raw-html", html: "<script>x</script>" }],
    });
    assert.equal(badBlock.status, 400);

    const updated = await api(owner, "PATCH", `${base}/${createdPage.body.data.id}`, {
      title: "About Us v2",
      isPublished: false,
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.data.isPublished, false);

    const deleted = await api(owner, "DELETE", `${base}/${createdPage.body.data.id}`);
    assert.equal(deleted.status, 200);
  });

  it("product visibility: upsert per storefront, cost fields never exposed, cross-business product rejected", async () => {
    const ownerA = await createOwnerCtx("SFP Vis A");
    const ownerB = await createOwnerCtx("SFP Vis B");
    await setBusinessPlan(ownerA.businessId, { features: { hostedStorefront: true } });
    const created = await api(
      ownerA,
      "POST",
      `/api/businesses/${ownerA.businessId}/storefronts`,
      { name: "Vis Shop", themeId: "cornerstone-general" },
    );
    const sfId = created.body.data.id as number;
    const productId = await stockedProduct(ownerA.businessId);
    const foreignProductId = await seedProduct(ownerB.businessId);

    const upsert = await api(
      ownerA,
      "PUT",
      `/api/businesses/${ownerA.businessId}/storefronts/${sfId}/products/${productId}`,
      { published: true, featured: true, seoTitle: "Buy this" },
    );
    assert.equal(upsert.status, 200);
    assert.equal(upsert.body.data.published, true);

    const foreign = await api(
      ownerA,
      "PUT",
      `/api/businesses/${ownerA.businessId}/storefronts/${sfId}/products/${foreignProductId}`,
      { published: true },
    );
    assert.equal(foreign.status, 404);

    const list = await api(
      ownerA,
      "GET",
      `/api/businesses/${ownerA.businessId}/storefronts/${sfId}/products`,
    );
    assert.equal(list.status, 200);
    assert.equal(list.body.data.length, 1);
    const raw = JSON.stringify(list.body);
    assert.ok(!raw.includes("cost"), "cost fields must never be exposed");
    assert.ok(!raw.includes("supplier"), "supplier fields must never be exposed");

    const remove = await api(
      ownerA,
      "DELETE",
      `/api/businesses/${ownerA.businessId}/storefronts/${sfId}/products/${productId}`,
    );
    assert.equal(remove.status, 200);
  });

  it("delivery zones and payment methods CRUD", async () => {
    const owner = await createOwnerCtx("SFP Settings Co");
    await setBusinessPlan(owner.businessId, { features: { hostedStorefront: true } });
    const created = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts`,
      { name: "Settings Shop", themeId: "freshmart-grocery" },
    );
    const sfId = created.body.data.id as number;
    const zonesBase = `/api/businesses/${owner.businessId}/storefronts/${sfId}/delivery-zones`;

    const zone = await api(owner, "POST", zonesBase, {
      name: "Dhaka city",
      areas: ["Dhanmondi", "Gulshan"],
      rate: 60,
      freeThreshold: 2000,
    });
    assert.equal(zone.status, 201);

    const zoneUpdated = await api(
      owner,
      "PATCH",
      `${zonesBase}/${zone.body.data.id}`,
      { rate: 80 },
    );
    assert.equal(zoneUpdated.status, 200);
    assert.equal(Number(zoneUpdated.body.data.rate), 80);

    const invalidZone = await api(owner, "POST", zonesBase, {
      name: "No areas",
      areas: [],
      rate: 10,
    });
    assert.equal(invalidZone.status, 400);

    const pmBase = `/api/businesses/${owner.businessId}/storefronts/${sfId}/payment-methods`;
    const pm = await api(owner, "PUT", pmBase, {
      methods: [
        { method: "cod", enabled: true, label: "Cash on delivery" },
        { method: "sslcommerz", enabled: false },
      ],
    });
    assert.equal(pm.status, 200);
    assert.equal(pm.body.data.length, 2);

    const pmGet = await api(owner, "GET", pmBase);
    assert.equal(pmGet.status, 200);
    assert.equal(pmGet.body.data.length, 2);
  });

  // -----------------------------------------------------------------------
  // Media
  // -----------------------------------------------------------------------

  it("media: presign issues scoped SigV4 URLs, quota enforced, register requires a real upload", async (t) => {
    const owner = await createOwnerCtx("SFP Media Co");
    await setBusinessPlan(owner.businessId, {
      features: { hostedStorefront: true },
      limits: { maxMediaStorageMb: 1 },
    });

    // Disallowed content type.
    const badType = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/media/presign`,
      { fileName: "x.svg", contentType: "image/svg+xml", sizeBytes: 100 },
    );
    assert.equal(badType.status, 400);

    // Over quota.
    const overQuota = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/media/presign`,
      { fileName: "big.png", contentType: "image/png", sizeBytes: 2 * 1024 * 1024 },
    );
    assert.equal(overQuota.status, 403);
    assert.equal(overQuota.body?.code, "PLAN_LIMIT_REACHED");

    // Valid presign — scoped key + signature.
    const presign = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/media/presign`,
      { fileName: "logo.png", contentType: "image/png", sizeBytes: 1024 },
    );
    assert.equal(presign.status, 200);
    assert.match(
      presign.body.data.objectKey,
      new RegExp(`^businesses/${owner.businessId}/storefront/[0-9a-f-]+\\.png$`),
    );
    assert.ok(presign.body.data.uploadUrl.includes("X-Amz-Signature="));
    assert.ok(presign.body.data.publicUrl.endsWith(presign.body.data.objectKey));

    // Registering without completing the upload fails (HEAD to a dead endpoint).
    const register = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts/media/register`,
      {
        objectKey: presign.body.data.objectKey,
        fileName: "logo.png",
        contentType: "image/png",
        bytes: 1024,
      },
    );
    assert.equal(register.status, 400);

    const uploadUrl=new URL(presign.body.data.uploadUrl);
    assert.equal(uploadUrl.origin,"https://cdn.example.test");
    assert.equal(uploadUrl.searchParams.get("X-Amz-SignedHeaders"),"content-type;host");
    assert.equal(presign.body.data.publicUrl,uploadUrl.origin+uploadUrl.pathname);
    const original=globalThis.fetch;
    const seen:string[]=[];
    t.mock.method(globalThis,"fetch",async (input:Parameters<typeof fetch>[0],init?:RequestInit)=>{
      if(String(input).startsWith("http://127.0.0.1:9/")){
        seen.push(init?.method??"GET");
        return new Response(null,{headers:{"content-length":"1024","content-type":"image/png"}});
      }
      return original(input,init);
    });
    const finish=(bytes:number,contentType="image/png")=>api(owner,"POST","/api/businesses/"+owner.businessId+"/storefronts/media/register",
      {objectKey:presign.body.data.objectKey,fileName:"logo.png",contentType,bytes});
    assert.equal((await finish(200)).status,400);
    assert.equal((await finish(1024,"image/jpeg")).status,400);
    const saved=await finish(1024);assert.equal(saved.status,201,JSON.stringify(saved.body));
    assert.equal((await finish(1024)).body.data.id,saved.body.data.id);
    assert.deepEqual(seen,["HEAD","HEAD","HEAD","HEAD"]);
    // Another business's object key is rejected outright.
    const ownerB = await createOwnerCtx("SFP Media B");
    await setBusinessPlan(ownerB.businessId, { features: { hostedStorefront: true } });
    const crossKey = await api(
      ownerB,
      "POST",
      `/api/businesses/${ownerB.businessId}/storefronts/media/register`,
      {
        objectKey: presign.body.data.objectKey,
        fileName: "logo.png",
        contentType: "image/png",
        bytes: 1024,
      },
    );
      assert.equal(crossKey.status, 400);
    });

  // -----------------------------------------------------------------------
  // Internal shopper surface (renderer endpoints)
  // -----------------------------------------------------------------------

  /** Product + default variant + stock at the business's default location. */
  async function seedVariantWithStock(
    businessId: number,
    qty: number,
    price = 100,
  ): Promise<number> {
    counter += 1;
    const locationRow = (
      await pg!.query(
        "SELECT id FROM locations WHERE business_id = $1 AND is_default = true LIMIT 1",
        [businessId],
      )
    ).rows[0] as { id: number } | undefined;
    const locationId: number =
      locationRow?.id ??
      (
        await pg!.query(
          `INSERT INTO locations (business_id, name, is_default) VALUES ($1, $2, true) RETURNING id`,
          [businessId, `SFP Location ${counter}`],
        )
      ).rows[0]!.id as number;
    const product = await pg!.query(
      `INSERT INTO products (business_id, name, description, product_type, tracking_type, status)
       VALUES ($1, $2, 'Renderer test product', 'physical', 'none', 'active') RETURNING id`,
      [businessId, `SFP Renderer Product ${counter}`],
    );
    const variant = await pg!.query(
      `INSERT INTO product_variants (business_id, product_id, sku, selling_price, is_default, status)
       VALUES ($1, $2, $3, $4, true, 'active') RETURNING id`,
      [businessId, product.rows[0]!.id, `SFPV-${Date.now()}-${counter}`, price],
    );
    await pg!.query(
      `INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity, reserved_quantity)
       VALUES ($1, $2, $3, $4, 0)`,
      [businessId, variant.rows[0]!.id, locationId, qty],
    );
    // FIFO consumption (order confirmation) draws from batches.
    await pg!.query(
      `INSERT INTO inventory_batches (business_id, variant_id, location_id, batch_number, purchase_price, quantity_received, quantity_remaining)
       VALUES ($1, $2, $3, $4, 80, $5, $5)`,
      [businessId, variant.rows[0]!.id, locationId, `SFPB-${Date.now()}-${counter}`, qty],
    );
    return variant.rows[0]!.id as number;
  }

  it("internal shopper surface: visibility-scoped catalog, COD checkout with server-side delivery fee, stock consumption, tracking", async () => {
    const owner = await createOwnerCtx("SFP Shopper Co");
    // Online-capable mode is required for storefront orders.
    await api(owner, "PATCH", `/api/businesses/${owner.businessId}/mode`, { mode: "omnichannel" });
    await setBusinessPlan(owner.businessId, {
      features: { hostedStorefront: true, storefrontCustomDomains: true },
    });
    const created = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts`,
      { name: "Shopper Shop", themeId: "cornerstone-general", subdomain: "sfp-shopper-shop" },
    );
    const sfId = created.body.data.id as number;
    const sfBase = `/api/businesses/${owner.businessId}/storefronts/${sfId}`;

    const visibleVariant = await seedVariantWithStock(owner.businessId, 10, 100);
    const hiddenVariant = await seedVariantWithStock(owner.businessId, 5, 50);

    for (const [variant, label] of [[visibleVariant,"Public"],[hiddenVariant,"Private"]] as const) {
      await pg!.query(
        `WITH c AS (INSERT INTO categories(business_id,name,status) VALUES($1,$2,'active') RETURNING id),
           br AS (INSERT INTO brands(business_id,name,status) VALUES($1,$2,'active') RETURNING id)
         UPDATE products SET category_id=c.id,brand_id=br.id FROM c,br
           WHERE products.id=(SELECT product_id FROM product_variants WHERE id=$3)`,
        [owner.businessId,label,variant]);
    }

    // Publish the visible product to the storefront.
    const visibility = await api(owner, "PUT", `${sfBase}/products/${
      (
        await pg!.query("SELECT product_id FROM product_variants WHERE id = $1", [visibleVariant])
      ).rows[0]!.product_id
    }`, { published: true });
    assert.equal(visibility.status, 200);

    // Delivery zone: ৳60, free over ৳1000.
    const zone = await api(owner, "POST", `${sfBase}/delivery-zones`, {
      name: "Inside Dhaka",
      areas: ["Dhanmondi", "Gulshan"],
      rate: 60,
      freeThreshold: 1000,
    });
    assert.equal(zone.status, 201);

    // Pre-policy store without saved rows retains its historical COD behavior.
    await pg!.query("delete from storefront_payment_methods where storefront_id=$1",[sfId]);
    const published = await api(owner, "POST", `${sfBase}/publish`);
    assert.equal(published.status, 200);

    // Config payload (published snapshot).
    const config = await internalApi("GET", `/api/internal/storefront/config?storefrontId=${sfId}`, internalToken);
    assert.equal(config.status, 200);
    assert.equal(config.body.data.available, true);
    assert.equal(config.body.data.storefront.themeId, "cornerstone-general");
    assert.equal(config.body.data.zones.length, 1);

    // Catalog honors opt-in visibility: hidden product absent.
    const catalog = await internalApi("GET", `/api/internal/storefront/catalog?storefrontId=${sfId}`, internalToken);
    assert.equal(catalog.status, 200);
    assert.equal(catalog.body.data.products.length, 1);
    for (const field of ["categories", "brands"])
      assert.deepEqual(catalog.body.data[field].map((row:{name:string})=>row.name),["Public"]);
    const hiddenProductId = (
      await pg!.query("SELECT product_id FROM product_variants WHERE id = $1", [hiddenVariant])
    ).rows[0]!.product_id as number;

    // Hidden product is not addressable.
    const hiddenProduct = await internalApi(
      "GET",
      `/api/internal/storefront/products/${hiddenProductId}?storefrontId=${sfId}`,
      internalToken,
    );
    assert.equal(hiddenProduct.status, 404);

    // Checkout: COD, zone fee ৳60 (subtotal 200 < 1000 threshold).
    const idempotencyKey = `sfp-checkout-${Date.now()}`;
    const checkoutRes = await fetch(`${baseUrl}/api/internal/storefront/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({
        storefrontId: sfId,
        customer: {
          name: "Test Shopper",
          phone: "01712345678",
          address: "House 5, Road 2",
          city: "Dhaka",
          area: "Dhanmondi",
        },
        lines: [{ variantId: visibleVariant, quantity: 2 }],
        deliveryZoneId: zone.body.data.id, reviewedTotal:260, reviewedLines:[{variantId:visibleVariant,unitPrice:100}],
        idempotencyKey,
      }),
    });
    assert.equal(checkoutRes.status, 201);
    const checkoutBody = (await checkoutRes.json()) as {
      data: { invoiceNumber: string; status: string; total: number; deliveryFee: number; duplicated: boolean };
    };
    assert.equal(checkoutBody.data.status, "completed");
    assert.equal(checkoutBody.data.total, 260); // goods 200 + delivery 60 (stage 5)
    assert.equal(checkoutBody.data.deliveryFee, 60);

    // Stock consumed through the FIFO workflow (10 → 8).
    const stock = await pg!.query(
      "SELECT quantity FROM inventory_stock WHERE variant_id = $1",
      [visibleVariant],
    );
    assert.equal(Number(stock.rows[0]!.quantity), 8);

    // Idempotent retry returns the same order.
    const retry = await fetch(`${baseUrl}/api/internal/storefront/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({
        storefrontId: sfId,
        customer: {
          name: "Test Shopper",
          phone: "01712345678",
          address: "House 5, Road 2",
          city: "Dhaka", area:"Dhanmondi",
        },
        lines: [{ variantId: visibleVariant, quantity: 2 }],
        deliveryZoneId: zone.body.data.id, reviewedTotal:260, reviewedLines:[{variantId:visibleVariant,unitPrice:100}],
        idempotencyKey,
      }),
    });
    assert.equal(retry.status, 201);
    const retryBody = (await retry.json()) as { data: { invoiceNumber: string; duplicated: boolean } };
    assert.equal(retryBody.data.duplicated, true);
    assert.equal(retryBody.data.invoiceNumber, checkoutBody.data.invoiceNumber);

    // Overselling is rejected.
    const oversell = await fetch(`${baseUrl}/api/internal/storefront/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({
        storefrontId: sfId,
        customer: {
          name: "Test Shopper",
          phone: "01712345678",
          address: "House 5, Road 2",
          city: "Dhaka", area:"Dhanmondi",
        },
        lines: [{ variantId: hiddenVariant, quantity: 99 }],
        deliveryZoneId: zone.body.data.id, reviewedTotal:260, reviewedLines:[{variantId:visibleVariant,unitPrice:100}],
        idempotencyKey: `sfp-oversell-${Date.now()}`,
      }),
    });
    assert.ok(oversell.status >= 400, "overselling must be rejected");

    // Order tracking: correct phone works, wrong phone is a neutral 404.
    const track = await fetch(`${baseUrl}/api/internal/storefront/orders/track`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({
        storefrontId: sfId,
        invoiceNumber: checkoutBody.data.invoiceNumber,
        phone: "01712345678",
      }),
    });
    assert.equal(track.status, 200);
    const trackBody = (await track.json()) as { data: { status: string } };
    assert.equal(trackBody.data.status, "completed");

    const wrongPhone = await fetch(`${baseUrl}/api/internal/storefront/orders/track`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({
        storefrontId: sfId,
        invoiceNumber: checkoutBody.data.invoiceNumber,
        phone: "01800000000",
      }),
    });
    assert.equal(wrongPhone.status, 404);

    // Unpublish → shopper surface closes.
    await api(owner, "POST", `${sfBase}/unpublish`);
    const closedConfig = await internalApi(
      "GET",
      `/api/internal/storefront/config?storefrontId=${sfId}`,
      internalToken,
    );
    assert.equal(closedConfig.body.data.available, false);
    const closedCheckout = await fetch(`${baseUrl}/api/internal/storefront/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({
        storefrontId: sfId,
        customer: { name: "Late Shopper", phone: "01712345678", address: "Somewhere 1", city: "Dhaka" },
        lines: [{ variantId: visibleVariant, quantity: 1 }],
        deliveryZoneId: zone.body.data.id,
        idempotencyKey: `sfp-late-${Date.now()}`,
      }),
    });
    assert.equal(closedCheckout.status, 400);
  });

  it("holds storefront pickup stock, marks orders ready, and records collection once", async () => {
    const owner = await createOwnerCtx("SFP Pickup Co");
    const businessPath = `/api/businesses/${owner.businessId}`;
    await setBusinessPlan(owner.businessId, { features: { hostedStorefront: true, multiLocation: true } });
    assert.equal((await api(owner, "PATCH", `${businessPath}/mode`, { mode: "omnichannel" })).status, 200);
    const created = await api(owner, "POST", `${businessPath}/storefronts`, {
      name: "Pickup Shop", themeId: "cornerstone-general", subdomain: "sfp-pickup-shop",
    });
    assert.equal(created.status, 201);
    const storefrontId = created.body.data.id as number;
    const storefrontPath = `${businessPath}/storefronts/${storefrontId}`;
    await prepareStore(owner,storefrontId);
    assert.equal((await api(owner, "POST", `${storefrontPath}/publish`)).status, 200);
    const variantId = await seedVariantWithStock(owner.businessId, 5, 100);
    const product = await pg!.query("SELECT product_id FROM product_variants WHERE id = $1", [variantId]);
    assert.equal((await api(owner, "PUT", `${storefrontPath}/products/${product.rows[0]!.product_id}`, { published: true })).status, 200);
    const activation = await api(owner, "POST", "/api/finance/activation", {
      accounts: [{ name: "Pickup Drawer", type: "cash", openingBalance: 0 }], inventoryValue: 400,
    });
    assert.equal(activation.status, 201);
    const storefront = async (action: string, body: object) => {
      const response = await fetch(`${baseUrl}/api/internal/storefront/orders${action}`, {
        method: "POST", headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
        body: JSON.stringify({ storefrontId, ...body }),
      });
      return { status: response.status, body: await response.json() };
    };
    const customer = { name: "Pickup customer", phone: "01700000222" };
    const cart = { reviewedTotal:200, reviewedLines:[{variantId,unitPrice:100}], storePickup: true, customer, lines: [{ variantId, quantity: 2 }], idempotencyKey: "test-pickup-first" };
    assert.equal((await storefront("", cart)).status, 400);
    assert.equal((await api(owner, "PATCH", storefrontPath, { storePickupEnabled: true })).status, 200);
    assert.equal((await storefront("", cart)).status,400);
    await api(owner,"PUT",storefrontPath+"/payment-methods",{methods:[{method:"cod",enabled:true,cashAtPickup:true}]});
    assert.equal((await storefront("", { ...cart, paymentMethod: "sslcommerz" })).status, 400);
    const order = await storefront("", cart);
    assert.equal(order.status, 201, JSON.stringify(order.body));
    assert.equal(order.body.data.total, 200);
    assert.equal(order.body.data.status, "pending");
    assert.equal(order.body.data.deliveryFee, 0);
    const saleId = order.body.data.saleId as number;
    const invoiceNumber = order.body.data.invoiceNumber as string;
    const path = `${businessPath}/orders/${saleId}`;
    assert.equal((await pg!.query("select origin_storefront_id from sales where id=$1",[saleId])).rows[0].origin_storefront_id,storefrontId);
    const track = (phone = customer.phone) => storefront("/track", { invoiceNumber, phone });
    const inventory = async () => (await pg!.query("SELECT quantity, reserved_quantity FROM inventory_stock WHERE variant_id = $1", [variantId])).rows[0];
    const assertNoPickupPayment = async (id: number) => {
      assert.equal((await pg!.query("SELECT 1 FROM sale_payments WHERE sale_id = $1", [id])).rowCount, 0);
      assert.equal((await pg!.query(
        "SELECT 1 FROM journal_entries WHERE business_id = $1 AND source_type = 'sale' AND source_id = $2",
        [owner.businessId, id],
      )).rowCount, 0);
    };
    assert.equal((await storefront("", cart)).body.data.saleId, saleId);
    assert.equal((await storefront("", { ...cart, customer: { ...customer, phone: "01700000333" } })).status, 409);
    assert.deepEqual(await inventory(), { quantity: 5, reserved_quantity: 2 });
    await assertNoPickupPayment(saleId);
    await assert.rejects(pg!.query("UPDATE inventory_stock SET quantity = 1 WHERE variant_id = $1", [variantId]), { constraint: "inventory_stock_pickup_hold" });
    assert.equal((await track()).body.data.pickup.code, null);
    assert.equal((await api(owner, "POST", `${path}/confirm`)).status, 409);
    assert.equal((await api(owner, "POST", `${path}/confirm-pickup`, { code: "AAAAAAAAAAAA", cashReceived: true })).status, 409);

    const otherLocation = await api(owner, "POST", "/api/locations", { name: "Other pickup counter" });
    assert.equal(otherLocation.status, 201);
    const otherLocationId = (await pg!.query("SELECT id FROM locations WHERE business_id = $1 AND name = 'Other pickup counter'", [owner.businessId])).rows[0]!.id;
    const wrongLocation = await fetch(`${baseUrl}${path}/ready-for-pickup`, {
      method: "POST", headers: { Authorization: `Bearer ${owner.token}`, "X-Business-Id": String(owner.businessId), "X-Location-Id": String(otherLocationId) },
    });
    assert.equal(wrongLocation.status, 404);

    assert.equal((await api(owner, "POST", `${path}/ready-for-pickup`)).status, 200);
    const ready = await track();
    assert.equal(ready.body.data.fulfillmentStatus, "ready_for_pickup");
    const code = ready.body.data.pickup.code as string;
    assert.match(code, /^[A-F0-9]{12}$/);
    assert.equal((await track("01700000333")).status, 404);
    assert.equal((await api(owner, "POST", `${path}/ready-for-pickup`)).status, 200);
    assert.deepEqual((await track()).body.data.pickup, ready.body.data.pickup);
    assert.equal((await api(owner, "GET", path)).body.data.pickupCode, undefined);
    assert.equal((await api(owner, "POST", `${path}/confirm-pickup`, { code, cashReceived: false })).status, 400);
    assert.equal((await api(owner, "POST", `${path}/confirm-pickup`, { code: code.replace(/^./, code[0] === "A" ? "B" : "A"), cashReceived: true })).status, 409);
    const collect = () => api(owner, "POST", `${path}/confirm-pickup`, { code, cashReceived: true });
    const collections = await Promise.all([collect(), collect()]);
    for (const collection of collections) assert.equal(collection.status, 200, JSON.stringify(collection.body));
    assert.deepEqual(await inventory(), { quantity: 3, reserved_quantity: 0 });
    const collected = await track();
    assert.equal(collected.body.data.fulfillmentStatus, "picked_up");
    assert.equal(collected.body.data.paymentStatus, "paid");
    assert.equal(collected.body.data.pickup.code, null);
    assert.deepEqual((await pg!.query("SELECT payment_method, amount FROM sale_payments WHERE sale_id = $1", [saleId])).rows,
      [{ payment_method: "cash", amount: "200.00" }]);
    assert.equal((await pg!.query("SELECT 1 FROM journal_entries WHERE business_id = $1 AND source_type = 'sale' AND source_id = $2", [owner.businessId, saleId])).rowCount, 1);
    const timeline = (await api(owner, "GET", `${path}/timeline`)).body.data as { eventType: string }[];
    assert.deepEqual(timeline.map((event) => event.eventType), ["created", "ready_for_pickup", "payment_recorded", "picked_up"]);

    const cancelled = await storefront("", { ...cart, idempotencyKey: "test-pickup-cancel" });
    assert.equal(cancelled.status, 201);
    const cancelledId = cancelled.body.data.saleId;
    const cancelledPath = `${businessPath}/orders/${cancelledId}`;
    const trackCancelled = () => storefront("/track", { invoiceNumber: cancelled.body.data.invoiceNumber, phone: customer.phone });
    assert.equal((await api(owner, "POST", `${cancelledPath}/ready-for-pickup`)).status, 200);
    const cancelledCode = (await trackCancelled()).body.data.pickup.code;
    assert.ok(cancelledCode);
    assert.deepEqual(await inventory(), { quantity: 3, reserved_quantity: 2 });
    assert.equal((await api(owner, "POST", `${cancelledPath}/cancel`)).status, 200);
    assert.equal((await api(owner, "POST", `${cancelledPath}/cancel`)).status, 200);
    const cancelledTracking = (await trackCancelled()).body.data;
    assert.equal(cancelledTracking.status, "cancelled");
    assert.equal(cancelledTracking.paymentStatus, "unpaid");
    assert.equal(cancelledTracking.pickup.code, null);
    assert.equal((await api(owner, "POST", `${cancelledPath}/confirm-pickup`, { code: cancelledCode, cashReceived: true })).status, 409);
    assert.deepEqual(await inventory(), { quantity: 3, reserved_quantity: 0 });
    await assertNoPickupPayment(cancelledId);
    const expiring = await storefront("", { ...cart, idempotencyKey: "test-pickup-expiry" });
    assert.equal(expiring.status, 201);
    const expiredId = expiring.body.data.saleId;
    const expiredPath = `${businessPath}/orders/${expiredId}`;
    assert.equal((await api(owner, "POST", `${expiredPath}/ready-for-pickup`)).status, 200);
    const expiredCode = (await storefront("/track", { invoiceNumber: expiring.body.data.invoiceNumber, phone: customer.phone })).body.data.pickup.code;
    await pg!.query("UPDATE sales SET pickup_expires_at = now() - interval '1 minute' WHERE id = $1", [expiredId]);
    assert.equal((await api(owner, "POST", `${expiredPath}/confirm-pickup`, { code: expiredCode, cashReceived: true })).status, 409);
    const { sweepExpiredPickups } = await import("../modules/commerce/pickup.service.js");
    assert.ok(await sweepExpiredPickups(new Date()) >= 1);
    assert.equal((await api(owner, "GET", expiredPath)).body.data.status, "cancelled");
    assert.deepEqual(await inventory(), { quantity: 3, reserved_quantity: 0 });
    await assertNoPickupPayment(expiredId);
  });

  it("edge policy: suspension stops serving, primary-domain redirect info, ssl-reported flips status only for verified domains", async () => {
    const owner = await createOwnerCtx("SFP Edge Co");
    await setBusinessPlan(owner.businessId, {
      features: { hostedStorefront: true, storefrontCustomDomains: true },
    });
    const created = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts`,
      { name: "Edge Shop", themeId: "cornerstone-general", subdomain: "sfp-edge-shop" },
    );
    const sfId = created.body.data.id as number;
    const sfBase = `/api/businesses/${owner.businessId}/storefronts/${sfId}`;

    const domain = await api(owner, "POST", `${sfBase}/domains`, {
      domain: "edge-shop.example.test",
    });
    assert.equal(domain.status, 201);
    await pg!.query(
      `UPDATE storefront_domains SET status = 'verified', verified_at = now() WHERE id = $1`,
      [domain.body.data.id],
    );

    await prepareStore(owner,sfId);
    const published = await api(owner, "POST", `${sfBase}/publish`);
    assert.equal(published.status, 200);

    // Normal published resolution: subdomain host, subdomain is primary.
    const resolvePath = `/api/internal/storefront/resolve?host=sfp-edge-shop.ezpos.store`;
    const resolved = await internalApi("GET", resolvePath, internalToken);
    assert.equal(resolved.body.data.resolved, true);
    assert.equal(resolved.body.data.storefront.primaryDomain, "sfp-edge-shop.ezpos.store");

    // SSL report: verified domain flips to issued...
    const ssl = await fetch(`${baseUrl}/api/internal/storefront/ssl-reported`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({ domain: "edge-shop.example.test" }),
    });
    assert.equal(ssl.status, 200);
    const afterSsl = await pg!.query(
      "SELECT ssl_status FROM storefront_domains WHERE id = $1",
      [domain.body.data.id],
    );
    assert.equal(afterSsl.rows[0]!.ssl_status, "issued");

    // ...but unknown domains are ignored.
    await fetch(`${baseUrl}/api/internal/storefront/ssl-reported`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({ domain: "never-connected.example.test" }),
    });
    const nothing = await pg!.query(
      "SELECT id FROM storefront_domains WHERE domain = 'never-connected.example.test'",
    );
    assert.equal(nothing.rows.length, 0);

    // Platform suspension stops resolution immediately (parked page path).
    await pg!.query("UPDATE businesses SET status = 'suspended' WHERE id = $1", [
      owner.businessId,
    ]);
    const suspended = await internalApi("GET", resolvePath, internalToken);
    assert.equal(suspended.body.data.resolved, false);
    // Custom-domain resolution is blocked too.
    const suspendedCustom = await internalApi(
      "GET",
      `/api/internal/storefront/resolve?host=edge-shop.example.test`,
      internalToken,
    );
    assert.equal(suspendedCustom.body.data.resolved, false);
    await pg!.query("UPDATE businesses SET status = 'active' WHERE id = $1", [
      owner.businessId,
    ]);

    // Restored: resolution resumes.
    const restored = await internalApi("GET", resolvePath, internalToken);
    assert.equal(restored.body.data.resolved, true);
  });
  it("online payments + shoppers: gateway session, verify-once core, IPN routing, shopper accounts", async () => {
    const owner = await createOwnerCtx("SFP Pay Co");
    await api(owner, "PATCH", `/api/businesses/${owner.businessId}/mode`, { mode: "omnichannel" });
    await setBusinessPlan(owner.businessId, {
      features: { hostedStorefront: true, storefrontCustomDomains: true },
    });
    const created = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts`,
      { name: "Pay Shop", themeId: "cornerstone-general", subdomain: "sfp-pay-shop" },
    );
    const sfId = created.body.data.id as number;
    const sfBase = `/api/businesses/${owner.businessId}/storefronts/${sfId}`;

    // Enable shopper accounts.
    const flagPatch = await api(owner, "PATCH", sfBase, { shopperAccountsEnabled: true });
    assert.equal(flagPatch.status, 200);

    const variant = await seedVariantWithStock(owner.businessId, 10, 100);
    const productId = (
      await pg!.query("SELECT product_id FROM product_variants WHERE id = $1", [variant])
    ).rows[0]!.product_id as number;
    await api(owner, "PUT", `${sfBase}/products/${productId}`, { published: true });
    const zone = await api(owner, "POST", `${sfBase}/delivery-zones`, {
      name: "Dhaka",
      areas: ["Dhanmondi"],
      rate: 60,
    });
    assert.equal(zone.status, 201);
    await api(owner,"PUT",sfBase+"/payment-methods",{methods:[{method:"sslcommerz",enabled:true}]});
    assert.equal((await api(owner, "POST", `${sfBase}/publish`)).status, 200);

    // Shopper accounts are opt-in: a storefront without the flag refuses.
    const disabledShop = await createOwnerCtx("SFP Pay NoAccounts");
    await setBusinessPlan(disabledShop.businessId, {
      features: { hostedStorefront: true },
    });
    const disabled = await api(
      disabledShop,
      "POST",
      `/api/businesses/${disabledShop.businessId}/storefronts`,
      { name: "No Accounts Shop", themeId: "cornerstone-general", subdomain: "sfp-no-accounts" },
    );
    assert.equal(disabled.status, 201);
    const registerDisabled = await fetch(`${baseUrl}/api/internal/storefront/shoppers/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({ storefrontId: disabled.body.data.id, email: "x@example.test", password: "password123", fullName: "Xy" }),
    });
    assert.equal(registerDisabled.status, 403);

    const register = await fetch(`${baseUrl}/api/internal/storefront/shoppers/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({ storefrontId: sfId, email: "shopper@example.test", password: "password123", fullName: "Test Shopper", phone: "01712345678" }),
    });
    assert.equal(register.status, 201);
    const registerBody = (await register.json()) as { data: { token: string } };
    assert.ok(registerBody.data.token);

    const badLogin = await fetch(`${baseUrl}/api/internal/storefront/shoppers/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({ storefrontId: sfId, email: "shopper@example.test", password: "wrong-password" }),
    });
    assert.equal(badLogin.status, 400);

    const login = await fetch(`${baseUrl}/api/internal/storefront/shoppers/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({ storefrontId: sfId, email: "shopper@example.test", password: "password123" }),
    });
    assert.equal(login.status, 200);
    const loginBody = (await login.json()) as { data: { token: string } };

    // --- Online payment flow (mock provider; deterministic val_id) ---
    const checkout = await fetch(`${baseUrl}/api/internal/storefront/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({
        storefrontId: sfId,
        customer: { name: "Paying Shopper", phone: "01712345678", address: "House 1", city: "Dhaka", area: "Dhanmondi" },
        lines: [{ variantId: variant, quantity: 1 }],
        deliveryZoneId: zone.body.data.id, reviewedTotal:160, reviewedLines:[{variantId:variant,unitPrice:100}],
        paymentMethod: "sslcommerz",
        returnOrigin: "https://sfp-pay-shop.ezpos.store",
        shopperToken: loginBody.data.token,
        idempotencyKey: `sfp-pay-${Date.now()}`,
      }),
    });
    assert.equal(checkout.status, 201);
    const checkoutBody = (await checkout.json()) as {
      data: { saleId: number; invoiceNumber: string; status: string; total: number; payment: { gatewayUrl: string } };
    };
    assert.equal(checkoutBody.data.status, "pending");
    assert.equal(checkoutBody.data.total, 160); // goods 100 + delivery 60
    assert.ok(checkoutBody.data.payment.gatewayUrl.includes("ord-"));

    const pendingMetrics = (await api(owner,"GET",sfBase+"/analytics")).body.data;
    assert.deepEqual([pendingMetrics.pendingOrders,pendingMetrics.pendingValue,pendingMetrics.revenue,pendingMetrics.collected],[1,160,0,0]);
    // Order pending, stock NOT consumed yet.
    const stockBefore = await pg!.query("SELECT quantity FROM inventory_stock WHERE variant_id = $1", [variant]);
    assert.equal(Number(stockBefore.rows[0]!.quantity), 10);

    // Wrong-amount verification is rejected.
    const wrongAmount = await fetch(`${baseUrl}/api/internal/storefront/orders/pay/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({ storefrontId: sfId, saleId: checkoutBody.data.saleId, valId: "MOCK-VALID-T-ord-"+checkoutBody.data.saleId+"-999" }),
    });
    assert.equal(wrongAmount.status, 400);

    // Correct verification: server-side core pays + confirms + consumes.
    const verify = await fetch(`${baseUrl}/api/internal/storefront/orders/pay/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({ storefrontId: sfId, saleId: checkoutBody.data.saleId, valId: "MOCK-VALID-T-ord-"+checkoutBody.data.saleId+"-160" }),
    });
    assert.equal(verify.status, 200);
    const verifyBody = (await verify.json()) as { data: { paid: boolean; status: string } };
    assert.equal(verifyBody.data.paid, true);
    assert.equal(verifyBody.data.status, "completed");

    const stockAfter = await pg!.query("SELECT quantity FROM inventory_stock WHERE variant_id = $1", [variant]);
    assert.equal(Number(stockAfter.rows[0]!.quantity), 9);

    // Ledger row recorded with the sslcommerz method.
    const ledger = await pg!.query(
      "SELECT payment_method, amount FROM sale_payments WHERE sale_id = $1",
      [checkoutBody.data.saleId],
    );
    assert.equal(ledger.rows.length, 1);
    assert.equal(ledger.rows[0]!.payment_method, "sslcommerz");
    assert.equal(Number(ledger.rows[0]!.amount), 160);

    // Idempotent verification does not double-record.
    const verifyAgain = await fetch(`${baseUrl}/api/internal/storefront/orders/pay/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({ storefrontId: sfId, saleId: checkoutBody.data.saleId, valId: "MOCK-VALID-T-ord-"+checkoutBody.data.saleId+"-160" }),
    });
    assert.equal(verifyAgain.status, 200);
    const ledgerAgain = await pg!.query(
      "SELECT count(*)::int AS n FROM sale_payments WHERE sale_id = $1",
      [checkoutBody.data.saleId],
    );
    assert.equal(ledgerAgain.rows[0]!.n, 1);

    // --- IPN routing for order payments (second order) ---
    const checkout2 = await fetch(`${baseUrl}/api/internal/storefront/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({
        storefrontId: sfId,
        customer: { name: "IPN Shopper", phone: "01712345679", address: "House 2", city: "Dhaka", area: "Dhanmondi" },
        lines: [{ variantId: variant, quantity: 1 }],
        deliveryZoneId: zone.body.data.id, reviewedTotal:160, reviewedLines:[{variantId:variant,unitPrice:100}],
        paymentMethod: "sslcommerz",
        returnOrigin: "https://sfp-pay-shop.ezpos.store",
        idempotencyKey: `sfp-ipn-${Date.now()}`,
      }),
    });
    assert.equal(checkout2.status, 201);
    const checkout2Body = (await checkout2.json()) as { data: { saleId: number; total: number } };

    const ipn = await fetch(`${baseUrl}/api/payments/ipn`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        tran_id: `ord-${checkout2Body.data.saleId}`,
        // Transaction-keyed form (what the mock gateway actually issues).
        val_id: `MOCK-VALID-T-ord-${checkout2Body.data.saleId}-${checkout2Body.data.total}`,
        status: "VALID",
      }).toString(),
    });
    assert.equal(ipn.status, 200);
    const ipnBody = (await ipn.json()) as { verified: boolean };
    assert.equal(ipnBody.verified, true);

    const ipnSale = await pg!.query(
      "SELECT payment_status, status FROM sales WHERE id = $1",
      [checkout2Body.data.saleId],
    );
    assert.equal(ipnSale.rows[0]!.payment_status, "paid");
    assert.equal(ipnSale.rows[0]!.status, "completed");

    // --- Shopper sees the order they placed while signed in ---
    const me = await fetch(
      `${baseUrl}/api/internal/storefront/shoppers/me?storefrontId=${sfId}`,
      { headers: { "x-internal-token": internalToken, Authorization: `Bearer ${loginBody.data.token}` } },
    );
    assert.equal(me.status, 200);
    const meBody = (await me.json()) as { data: { shopper: { email: string }; orders: Array<{ invoiceNumber: string }> } };
    assert.equal(meBody.data.shopper.email, "shopper@example.test");
    assert.ok(
      meBody.data.orders.some((order) => order.invoiceNumber === checkoutBody.data.invoiceNumber),
      "shopper order history must include their order",
    );
  });
  async function phaseThree(key:string,stock=12){
    const owner=await createOwnerCtx("SFP Operations "+key);
    const b=owner.businessId,root="/api/businesses/"+b;
    await api(owner,"PATCH",root+"/mode",{mode:"omnichannel"});
    await setBusinessPlan(b,{features:{hostedStorefront:true}});
    const id=(await api(owner,"POST",root+"/storefronts",{name:"Operations",themeId:"cornerstone-general",subdomain:"sfp-ops-"+key})).body.data.id;
    const path=root+"/storefronts/"+id,orders=root+"/orders";
    const variantId=await seedVariantWithStock(b,stock);
    const pid=(await pg!.query("select product_id from product_variants where id=$1",[variantId])).rows[0].product_id;
    await api(owner,"PUT",path+"/products/"+pid,{published:true});
    const zone=(await api(owner,"POST",path+"/delivery-zones",{name:"Dhaka",areas:["Dhaka"],rate:0})).body.data.id;
    const settings=async(extra={})=>api(owner,"PUT",path+"/payment-methods",{methods:[{method:"cod",enabled:true,...extra},{method:"sslcommerz",enabled:true}]});
    await settings();
    assert.equal((await api(owner,"POST",path+"/publish")).status,200);
    const buy=async(name:string,quantity=1,paymentMethod="cod",storePickup=false,unitPrice=100)=>{
      const r=await fetch(baseUrl+"/api/internal/storefront/orders",{method:"POST",headers:{"Content-Type":"application/json","x-internal-token":internalToken},
        body:JSON.stringify({storefrontId:id,customer:{name:"Test buyer",phone:"01712345678",city:"Dhaka",address:"Road 5"},
        lines:[{variantId,quantity}],deliveryZoneId:zone,storePickup,paymentMethod,reviewedTotal:quantity*unitPrice,
        reviewedLines:[{variantId,unitPrice}],returnOrigin:"https://store.example.test",idempotencyKey:"ops-"+b+"-"+name})});
      return {status:r.status,body:await r.json()};
    };
    const place=async(...args:Parameters<typeof buy>)=>{
      const r=await buy(...args);assert.equal(r.status,201,JSON.stringify(r.body));return r.body.data.saleId as number;
    };
    const balance=async()=> (await pg!.query("select quantity,reserved_quantity as held from inventory_stock where variant_id=$1",[variantId])).rows[0];
    const sale=async(n:number)=>(await pg!.query("select status,payment_status,due_amount,cod_confirm_by from sales where id=$1",[n])).rows[0];
    const act=(n:number,route:string,body={})=>api(owner,"POST",orders+"/"+n+"/"+route,body);
    const queue=async()=>{const r=await api(owner,"GET",orders+"/exceptions");assert.equal(r.status,200,JSON.stringify(r.body));return r.body.data as {id:number;kind:string}[]};
    return {owner,b,id,path,orders,settings,place,buy,balance,sale,act,queue,variantId};
  }

  it("phase ten reconciles drawer cash on failed delivery, split COD, pickup and refund retries", async () => {
    const { owner, b, path, place, settings, act, balance } = await phaseThree("drawer", 6);
    const post = (route: string, data: unknown) => api(owner, "POST", "/api/" + route, data);
    const current = async () => Number((await api(owner, "GET", "/api/sessions/current")).body.data.expectedCash);
    const sale = await place("parcel", 2);
    for (const [step, data] of [
      ["start-processing", {}],
      ["packages", { packageType: "box" }],
      ["ready-to-ship", {}],
      ["ship", { courierName: "Manual", trackingNumber: "D-10" }],
      ["delivery-failed", { note: "No answer" }],
      ["parcel", { kind: "reattempt", note: "Customer confirmed address" }],
    ] as const) {
      const response = await act(sale, step, data);
      assert.ok(response.status < 300, step + JSON.stringify(response.body));
    }
    await api(owner, "PATCH", path, { storePickupEnabled: true });
    await settings({ cashAtPickup: true });
    const pickup = await place("pickup", 1, "cod", true);
    assert.equal((await act(pickup, "ready-for-pickup")).status, 200);
    const code = (await pg!.query("select pickup_code from sales where id=$1", [pickup])).rows[0].pickup_code;
    const collect = () => act(pickup, "confirm-pickup", { code, cashReceived: true });
    const idempotencyKey = crypto.randomUUID();
    const deliver = () =>
      act(sale, "deliver", { codCollected: true, codMethod: "cash", codAmount: 75, idempotencyKey });
    await pg!.query(
      "insert into pos_settings(business_id,require_open_drawer) values($1,true) on conflict(business_id) do update set require_open_drawer=true",
      [b],
    );
    assert.equal((await deliver()).status, 409, "COD without a required drawer");
    assert.equal((await collect()).status, 409, "pickup without a required drawer");
    assert.equal(
      (await pg!.query("select count(*)::int n from sale_payments where business_id=$1", [b])).rows[0].n,
      0,
    );
    assert.deepEqual(await balance(), { quantity: 4, held: 1 });
    const register = await post("registers", { name: "Dispatch desk" });
    assert.equal(register.status, 201, JSON.stringify(register.body));
    const opened = await post("registers/" + register.body.data.id + "/open", { openingCash: 500 });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const session = opened.body.data.id;
    assert.equal((await act(sale, "deliver", { codCollected: true, codAmount: 75 })).status, 400);
    for (const r of await Promise.all([deliver(), deliver()]))
      assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(await current(), 575);
    assert.equal((await act(sale, "deliver", { codCollected: true, codAmount: 50, idempotencyKey })).status, 409);
    assert.equal(
      (await act(sale, "deliver", { codCollected: true, codAmount: 75, idempotencyKey: crypto.randomUUID() }))
        .status,
      200,
    );
    assert.equal(await current(), 650);
    assert.equal((await act(sale, "deliver", { codCollected: true, codMethod: "card" })).status, 200);
    assert.equal(await current(), 650);
    for (const r of await Promise.all([collect(), collect()]))
      assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(await current(), 750);
    assert.deepEqual(await balance(), { quantity: 3, held: 0 });
    const refund = {
      reason: "other",
      disposition: "restock",
      refundMethod: "cash",
      idempotencyKey: crypto.randomUUID(),
    };
    for (let k = 0; k < 2; k++) {
      const r = await post("sold_products/refunds_all/" + pickup, refund);
      assert.ok(r.status < 300, JSON.stringify(r.body));
    }
    assert.equal(await current(), 650);
    assert.deepEqual(await balance(), { quantity: 4, held: 0 });
    const close = await post("sessions/" + session + "/close", { countedCash: 650 });
    assert.equal(close.status, 200, JSON.stringify(close.body));
    assert.equal(close.body.data.difference, 0);
    assert.equal(close.body.data.expectedCash, 650);
    console.log("PHASE10 drawer opening=500 cashCOD=150 cardCOD=50 pickup=100 refund=100 closing=650 variance=0");
  });

  it("phase ten competes for the last unit across POS and hosted checkout without using another branch", async () => {
    const { owner, b, variantId, buy } = await phaseThree("lastunit", 1);
    const other = (
      await pg!.query(
        "insert into locations(business_id,name,location_type,status) values($1,'East','store','active') returning id",
        [b],
      )
    ).rows[0].id;
    await pg!.query(
      "insert into inventory_stock(business_id,variant_id,location_id,quantity,reserved_quantity) values($1,$2,$3,4,0)",
      [b, variantId, other],
    );
    await pg!.query(
      "insert into inventory_batches(business_id,variant_id,location_id,batch_number,purchase_price,quantity_received,quantity_remaining) values($1,$2,$3,'OTHER',80,4,4)",
      [b, variantId, other],
    );
    const pos = () =>
      api(owner, "POST", "/api/sales", {
        saleDate: new Date().toISOString(),
        customerId: null,
        payments: [{ method: "cash", amount: 100, tendered: 100 }],
        discount: null,
        vatPercent: null,
        items: [{ variantId, quantity: 1, unitPrice: 100, discount: null }],
      });
    const pair = await Promise.all([pos(), buy("last")]);
    assert.equal(pair.filter((r) => r.status === 201).length, 1, JSON.stringify(pair).slice(0, 700));
    const denied = pair.find((r) => r.status !== 201)!;
    assert.ok(
      [400, 409].includes(denied.status) &&
        /stock|unavailable|sold out|inventory|available/i.test(denied.body.message),
      JSON.stringify(denied),
    );
    const snapshot = await pg!.query(
      `select i.location_id=$3 as other,i.quantity,i.reserved_quantity,
        (select sum(quantity_remaining)::int from inventory_batches where variant_id=i.variant_id and location_id=i.location_id) as fifo
        from inventory_stock i where i.business_id=$1 and i.variant_id=$2 order by other`,
      [b, variantId, other],
    );
    assert.deepEqual(snapshot.rows, [
      { other: false, quantity: 0, reserved_quantity: 0, fifo: 0 },
      { other: true, quantity: 4, reserved_quantity: 0, fifo: 4 },
    ]);
    assert.equal((await pg!.query("select count(*)::int n from sales where business_id=$1", [b])).rows[0].n, 1);
    console.log(
      "PHASE10 last unit POS=" + pair[0].status + " hosted=" + pair[1].status + " sold=1 otherBranch=4",
    );
  });

  it("phase ten blocks queued POS sales on a hosted hold and reconciles one replay after cancellation", async () => {
    const { owner, b, variantId, place, settings, balance, act } = await phaseThree("replay", 1);
    await settings({ confirmation: "manual" });
    const sale = await place("held");
    assert.deepEqual(await balance(), { quantity: 1, held: 1 });
    const payload = {
      saleDate: new Date().toISOString(),
      customerId: null,
      payments: [{ method: "cash", amount: 100, tendered: 100 }],
      discount: null,
      vatPercent: 0,
      idempotencyKey: "offline-" + crypto.randomUUID(),
      items: [{ variantId, quantity: 1, unitPrice: 100, discount: null }],
    };
    const replay = () => api(owner, "POST", "/api/sales", payload);
    const blocked = await replay();
    assert.ok(
      [400, 404, 409].includes(blocked.status) &&
        /stock|reserved|available|inventory/i.test(blocked.body.message),
      JSON.stringify(blocked).slice(0, 400),
    );
    assert.deepEqual(await balance(), { quantity: 1, held: 1 });
    const payments = async () =>
      (
        await pg!.query(
          "select count(*)::int n,coalesce(sum(amount),0)::float total from sale_payments where business_id=$1",
          [b],
        )
      ).rows[0];
    assert.deepEqual(await payments(), { n: 0, total: 0 });
    for (let k = 0; k < 2; k++)
      assert.equal((await act(sale, "cancel", { reason: "Customer declined" })).status, 200);
    assert.deepEqual(await balance(), { quantity: 1, held: 0 });
    const accepted = await replay();
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body).slice(0, 300));
    const again = await replay();
    assert.equal(accepted.body.data.sale.id, again.body.data.sale.id);
    assert.deepEqual(await balance(), { quantity: 0, held: 0 });
    assert.deepEqual(await payments(), { n: 1, total: 100 });
    console.log("PHASE10 held=1 POS conflict=" + blocked.status + " cancellation and retry sold=1 payments=1");
  });

  it("manual COD holds, assigns, reminds, accepts once, rejects, expires and applies thresholds",async()=>{
    const {owner,orders,settings,place,balance,sale,act,queue}=await phaseThree("manual");
    const {sweepExpiredReservations:sweep}=await import("../jobs/commerceJobs.js");
    assert.equal((await settings({confirmation:"manual",confirmMinutes:5})).status,200);
    const id=await place("manual",2);
    assert.equal((await sale(id)).status,"pending");
    assert.deepEqual(await balance(),{quantity:12,held:2});
    assert.ok((await queue()).some(r=>r.id===id&&r.kind==="confirmation"));
    const branch=await api(owner,"GET",orders+"/"+id+"/branch-stock");
    assert.equal(branch.status,200,JSON.stringify(branch.body));
    assert.deepEqual([branch.body.data[0].physical,branch.body.data[0].held,branch.body.data[0].available],[12,2,10]);
    assert.equal((await act(id,"assign",{userId:owner.userId})).status,200);
    await sweep();await sweep();
    assert.equal((await pg!.query("select 1 from sale_order_events where sale_id=$1 and event_type='confirmation_reminder'",[id])).rowCount,1);
    assert.equal((await act(id,"start-processing")).status,409);
    assert.equal((await act(id,"mark-paid",{method:"cash"})).status,409);
    const confirmations=await Promise.all([act(id,"confirm"),act(id,"confirm")]);
    assert.deepEqual(confirmations.map(r=>r.status),[200,200],JSON.stringify(confirmations));
    assert.equal((await sale(id)).payment_status,"unpaid");
    assert.deepEqual(await balance(),{quantity:10,held:0});
    assert.equal((await act(id,"cancel",{reason:"too late"})).status,409);
    const reject=await place("reject");
    assert.equal((await act(reject,"cancel")).status,400);
    for(let i=0;i<2;i++)assert.equal((await act(reject,"cancel",{reason:"Buyer declined"})).status,200);
    const expire=await place("expire");
    const later=new Date(Date.now()+360000);
    await sweep(later);await sweep(later);
    assert.equal((await sale(expire)).status,"cancelled");
    assert.deepEqual(await balance(),{quantity:10,held:0});
    assert.equal((await settings({confirmation:"threshold"})).status,400);
    await settings({confirmation:"threshold",confirmThreshold:200});
    assert.equal((await sale(await place("small"))).status,"completed");
    assert.equal((await sale(await place("threshold",2))).status,"pending");
    assert.deepEqual(await balance(),{quantity:9,held:2});
  });

  it("expires abandoned hosted payments and quarantines repeated late captures for finance",async()=>{
    const {place,sale,act,queue,balance}=await phaseThree("expiry");
    const {sweepExpiredReservations:sweep}=await import("../jobs/commerceJobs.js");
    const {verifyOrderPayment:verify}=await import("../modules/commerce/orderPayments.service.js");
    const id=await place("gateway",1,"sslcommerz");
    assert.equal((await act(id,"confirm")).status,409);
    await pg!.query("update inventory_reservations set expires_at=now()-interval '1 second' where sale_id=$1",[id]);
    assert.ok((await queue()).some(r=>r.id===id&&r.kind==="stale_hold"));
    await Promise.all([sweep(),sweep()]);
    assert.equal((await sale(id)).status,"cancelled");
    assert.equal((await pg!.query("select status from online_order_payments where sale_id=$1",[id])).rows[0].status,"cancelled");
    const capture=()=>verify({tranId:"ord-"+id,valId:"MOCK-VALID-T-ord-"+id+"-100"});
    await Promise.all([capture(),capture()]);
    assert.equal((await pg!.query("select 1 from sale_order_events where sale_id=$1 and event_type='capture_review'",[id])).rowCount,1);
    assert.equal((await pg!.query("select 1 from sale_payments where sale_id=$1",[id])).rowCount,0);
    assert.deepEqual(await balance(),{quantity:12,held:0});
    assert.ok((await queue()).some(r=>r.id===id&&r.kind==="capture_review"));
    const note={kind:"capture_review",action:"refund_verified",note:"Bank refund receipt TEST123"};
    assert.equal((await act(id,"exceptions",{...note,note:""})).status,400);
    assert.equal((await act(id,"exceptions",note)).status,200);
    assert.equal((await act(id,"exceptions",note)).status,409);
    assert.ok(!(await queue()).some(r=>r.id===id));
    const missing=await place("missing",1,"sslcommerz");
    await pg!.query("update inventory_reservations set expires_at=now()-interval '1 second' where sale_id=$1",[missing]);
    assert.equal((await verify({tranId:"ord-"+missing,valId:"MOCK-VALID-T-ord-"+missing+"-100"})).paid,false);
    assert.equal((await sale(missing)).status,"cancelled");
    assert.deepEqual(await balance(),{quantity:12,held:0});
  });

  it("links hosted capture to original-tender allocation and replays a damaged refund once",async()=>{
    const {owner,place,balance,sale,queue}=await phaseThree("refund");
    const {verifyOrderPayment:verify}=await import("../modules/commerce/orderPayments.service.js");
    const id=await place("refund",2,"sslcommerz");
    const capture=()=>verify({tranId:"ord-"+id,valId:"MOCK-VALID-T-ord-"+id+"-200"});
    await Promise.all([capture(),capture()]);
    const request={disposition:"damaged",reason:"damaged",refundMethod:"original_payment",idempotencyKey:crypto.randomUUID()};
    const refund=()=>api(owner,"POST","/api/sold_products/refunds_all/"+id,request);
    const first=await refund();assert.equal(first.status,200,JSON.stringify(first.body));
    assert.equal((await refund()).status,200);
    await capture();
    assert.equal((await sale(id)).status,"refunded");
    assert.deepEqual(await balance(),{quantity:10,held:0});
    const rows=(await pg!.query("select a.status,a.amount,a.provider_refund_id from sale_refunds f join sale_refund_allocations a on a.refund_id=f.id where f.sale_id=$1",[id])).rows;
    assert.equal(rows.length,1);assert.equal(rows[0].status,"completed");assert.equal(Number(rows[0].amount),200);
    assert.ok(rows[0].provider_refund_id);
    await pg!.query("update sale_refund_allocations set status='needs_review' where refund_id in (select id from sale_refunds where sale_id=$1)",[id]);
    assert.ok((await queue()).some(r=>r.id===id&&r.kind==="failed_reversal"));
  });

  it("phase eight reconciles concurrent sales, retries, counters and owner-only operational alerts",async()=>{
    const {owner,b,id,path,buy,balance,queue}=await phaseThree("qualification",10);
    const {monitor,storeAlerts}=await import("../modules/storefronts/operations.js");
    const stale=await buy("stale",1,"cod",false,99);
    assert.equal(stale.status,409);
    const accepted=await buy("repeat");
    assert.equal(accepted.status,201);
    const replay=await buy("repeat");
    assert.equal(replay.body.data.saleId,accepted.body.data.saleId);
    const timed=async(i:number)=>{
      const start=performance.now();
      const response=await buy("burst-"+i);
      return {status:response.status,message:response.body.message,ms:Math.round(performance.now()-start)};
    };
    const burst=await Promise.all(Array.from({length:16},(_,i)=>timed(i)));
    const times=burst.map(r=>r.ms).sort((a,b)=>a-b);
    console.log("QUALIFY checkout concurrency=16 p50_ms="+times[7]+" p95_ms="+times[15]+" accepted="+burst.filter(r=>r.status===201).length);
    assert.equal(burst.filter(r=>r.status===201).length,9);
    const declined=burst.filter(r=>r.status!==201);assert.equal(declined.length,7);
    for(const r of declined)assert.ok([409,400].includes(r.status)&&/stock|unavailable|sold out|inventory/i.test(r.message),JSON.stringify(r));
    assert.deepEqual(await balance(),{quantity:0,held:0});
    const rows=await pg!.query("select count(distinct s.id)::int orders,sum(i.quantity)::int units,sum(i.line_total)::float gross from sales s join sale_items i on i.sale_id=s.id where s.origin_storefront_id=$1",[id]);
    assert.deepEqual(rows.rows[0],{orders:10,units:10,gross:1000});
    let health=await monitor(b,id);
    for(let i=0;i<30&&health.methods[0]?.attempts!==19;i++){
      await new Promise(r=>setTimeout(r,50));health=await monitor(b,id);
    }
    assert.deepEqual(health.methods,[{method:"cod",attempts:19,accepted:11,changed:1,errors:0,placed:10,completed:10}]);
    assert.equal(health.money,0);
    const n=accepted.body.data.saleId;
    await pg!.query("update sale_items set line_total=line_total+1 where sale_id=$1",[n]);
    try{
      assert.ok((await queue()).some(r=>r.id===n&&r.kind==="totals_mismatch"));
      const detail=await api(owner,"GET",path);
      assert.equal(detail.body.data.operations.money,1);
      await Promise.all([storeAlerts(id),storeAlerts(id)]);
      const alerts=await pg!.query("select recipient_user_id from notifications where business_id=$1 and dedupe_key like 'store-health:%:money:%'",[b]);
      assert.deepEqual(alerts.rows,[{recipient_user_id:owner.userId}]);
    }finally{
      await pg!.query("update sale_items set line_total=line_total-1 where sale_id=$1",[n]);
    }
    assert.equal((await monitor(b,id)).money,0);
    await pg!.query("insert into sale_shipments(business_id,sale_id,courier_provider,courier_invoice,courier_booking_state,courier_booking_at) values($1,$2,'steadfast','LOCAL-' || ($2::int)::text,'booking',now())",[b,n]);
    assert.equal((await monitor(b,id)).courier, 0);
    await pg!.query("update sale_shipments set courier_booking_at=now()-interval '11 minutes' where sale_id=$1",[n]);
    assert.ok((await monitor(b,id)).alerts.includes("courier"));
    await pg!.query("update sale_shipments set courier_booking_state='review' where sale_id=$1",[n]);
    assert.equal((await monitor(b,id)).courier, 1);
    await pg!.query("update sale_shipments set courier_booking_state='booked' where sale_id=$1",[n]);
    assert.equal((await monitor(b,id)).courier, 0);
    const {checkoutMetric}=await import("../modules/storefronts/operations.js");
    await Promise.all(Array.from({length:3},()=>checkoutMetric(id,"sslcommerz","error")));
    assert.ok((await monitor(b,id)).alerts.includes("checkout"));
    const feed=await internalApi("GET","/api/internal/storefront/catalog?storefrontId="+id+"&feed=1",internalToken);
    assert.equal(feed.body.data.pageSize,50);
    const catalog=async()=>{
      const start=performance.now();
      const r=await internalApi("GET","/api/internal/storefront/catalog?storefrontId="+id,internalToken);
      assert.equal(r.status,200);
      return Math.round(performance.now()-start);
    };
    await catalog();
    const ms:number[]=[];
    for(let i=0;i<5;i++)ms.push(...await Promise.all(Array.from({length:8},catalog)));
    ms.sort((a,b)=>a-b);
    console.log("QUALIFY catalog concurrency=8 samples=40 p50_ms="+ms[19]+" p95_ms="+ms[37]);
  });

  it("phase seven allocates coupons through finance, partial returns, cancellation and campaign limits",async()=>{
    const {owner,b,id,path,variantId,settings,act,queue}=await phaseThree("offer");
    const zone=(await api(owner,"POST",path+"/delivery-zones",{name:"Remote",areas:["Savar"],rate:60})).body.data.id;
    const coupon=(await pg!.query("insert into coupons(business_id,code,discount_type,value,usage_limit) values($1,'TEN','percentage',10,1) returning id",[b])).rows[0].id;
    const cfg={couponIds:[coupon],social:true,campaigns:["winter"],shipping:true,stackShipping:true,ga:true,capi:true,test:true};
    const save=async(extra={})=>api(owner,"PUT",path+"/growth",{...cfg,...extra});
    assert.equal((await save()).status,200);
    const buy=(key:string,extra={})=>internalApi("POST","/api/internal/storefront/orders",internalToken,{
     storefrontId:id,customer:{name:"Test buyer",phone:"01712345678",city:"Dhaka",area:"Savar",address:"Road 1"},
     lines:[{variantId,quantity:2}],deliveryZoneId:zone,paymentMethod:"cod",reviewedTotal:180,reviewedLines:[{variantId,unitPrice:100}],
     coupon:"TEN",campaign:"winter",source:"whatsapp",consent:true,storefrontSession:crypto.randomUUID(),idempotencyKey:"growth-"+b+key,...extra});
    await settings({confirmation:"manual"});
    await save({segment:"returning"});assert.equal((await buy("guest")).status,400);
    await save({stackShipping:false});const separate=await buy("separate");
    assert.equal(separate.status,409);assert.equal(separate.body.quote.total,240);
    await save();
    const wrong=await buy("quote",{reviewedTotal:260});
    assert.equal(wrong.status,409,JSON.stringify(wrong.body));assert.equal(wrong.body.quote.couponDiscount,20);
    const held=await buy("held");assert.equal(held.status,201,JSON.stringify(held.body));
    assert.equal((await act(held.body.data.saleId,"cancel",{reason:"changed mind"})).status,200);
    await settings({confirmation:"automatic"});
    await setBusinessPlan(b,{features:{hostedStorefront:true,storefrontAnalytics:true,advancedReports:true}});
    await api(owner,"PATCH",path,{analyticsEnabled:true});
    const pair=await Promise.all([buy("one"),buy("two")]);
    assert.deepEqual(pair.map(x=>x.status).sort(),[201,400].sort(),JSON.stringify(pair));
    const saleId=pair.find(r=>r.status===201)!.body.data.saleId;
    assert.equal((await queue()).some(r=>r.id===saleId&&r.kind==="totals_mismatch"),false);
    const sale=(await pg!.query("select s.final_total,s.delivery_fee,a.shipping_saved,a.source,a.campaign from sales s join storefront_attribution a on a.sale_id=s.id where s.id=$1",[saleId])).rows[0];
    assert.deepEqual([Number(sale.final_total),Number(sale.delivery_fee),Number(sale.shipping_saved),sale.source,sale.campaign],[180,0,60,"whatsapp","winter"]);
    for(const [step,data] of [["start-processing",{}],["packages",{packageType:"box"}],["ready-to-ship",{}],["ship",{courierName:"Manual",trackingNumber:"789"}],["deliver",{codCollected:true,codMethod:"cash"}]] as const)assert.ok((await act(saleId,step,data)).status<300);
    const {conversions}=await import("../modules/storefronts/retention.js");
    await api(owner,"PATCH",path,{analyticsEnabled:false});
    await conversions();
    const events=async()=> (await pg!.query("select status,destination from storefront_conversions where sale_id=$1",[saleId])).rows;
    assert.equal((await events()).length,0);
    await api(owner,"PATCH",path,{analyticsEnabled:true});
    await Promise.all([conversions(),conversions()]);
    assert.deepEqual((await events()).map(r=>r.destination).sort(),["capi","ga"]);
    assert.ok((await events()).every(r=>r.status==="test"));
    const item=(await pg!.query("select id from sale_items where sale_id=$1",[saleId])).rows[0].id;
    const refund=await api(owner,"POST","/api/sold_products/refunds_all/"+saleId,{reason:"other",disposition:"restock",quantities:[{saleItemId:item,quantity:1}],idempotencyKey:crypto.randomUUID()});
    assert.equal(refund.status,200,JSON.stringify(refund.body));
    assert.equal(Number((await pg!.query("select refund_total from sale_refunds where sale_id=$1",[saleId])).rows[0].refund_total),90);
    const report=await api(owner,"GET",path+"/analytics");
    assert.equal(report.status,200,JSON.stringify(report.body));
    assert.equal(Number(report.body.data.discounts),20);
    assert.equal(Number(report.body.data.campaigns.find((c:any)=>c.campaign==="winter").refunds),90);
  });

  it("phase seven isolates shoppers, moderates feedback and suppresses recovery after purchase or opt-out",async()=>{
   const {owner,b,id,path,variantId,act}=await phaseThree("member");
   await api(owner,"PATCH",path,{shopperAccountsEnabled:true});
   const cfg={reviews:true,alerts:true,recovery:true,referrals:true};
   assert.equal((await api(owner,"PUT",path+"/growth",cfg)).status,200);
   const register=async(n:number)=>(await internalApi("POST","/api/internal/storefront/shoppers/register",internalToken,{storefrontId:id,email:"person"+n+"@example.test",password:"password123",fullName:"Guest Name"})).body.data.token;
   const token=await register(1),other=await register(2);
   const member=(action:string,data={})=>internalApi("POST","/api/internal/storefront/member",internalToken,{storefrontId:id,token,action,...data});
   const p=(await pg!.query("select product_id from product_variants where id=$1",[variantId])).rows[0].product_id;
   assert.equal((await member("wish",{subject:p,enabled:true})).status,200);
   assert.equal((await member("addresses",{addresses:[{city:"Dhaka",area:"",address:"Road 42",landmark:"",thana:"",division:""}]})).body.data.addresses.length,1);
   assert.deepEqual((await member("profile",{token:other})).body.data.wishlist,[]);
   assert.equal((await member("review",{subject:p,rating:5,body:"Great"})).status,400);
   const zone=(await api(owner,"GET",path+"/delivery-zones")).body.data[0].id;
   const buy=async(key:string,extra={})=>internalApi("POST","/api/internal/storefront/orders",internalToken,{
    storefrontId:id,shopperToken:token,...extra,customer:{name:"Test buyer",phone:"01712345678",city:"Dhaka",address:"Road 1"},
    lines:[{variantId,quantity:1}],deliveryZoneId:zone,paymentMethod:"cod",reviewedTotal:100,reviewedLines:[{variantId,unitPrice:100}],idempotencyKey:"member-"+b+key});
   const sale=await buy("first");assert.equal(sale.status,201,JSON.stringify(sale.body));const n=sale.body.data.saleId;
   assert.equal((await member("reorder",{subject:n,token:other})).status,404);
   assert.equal((await member("reorder",{subject:n})).body.data.lines[0].variantId,variantId);
   for(const [step,data] of [["start-processing",{}],["packages",{packageType:"box"}],["ready-to-ship",{}],["ship",{courierName:"Manual",trackingNumber:"1234"}],["deliver",{codCollected:true,codMethod:"cash"}]] as const)assert.ok((await act(n,step,data)).status<300);
   assert.equal((await member("return",{subject:n,body:"Damaged packaging"})).status,200);
   const review=await member("review",{subject:p,rating:4,body:"Good book"});
   assert.equal(review.status,200,JSON.stringify(review.body));
   assert.equal((await member("public",{subject:p})).body.data.reviews.length,0);
   const request=(await api(owner,"GET",path+"/growth")).body.data.requests.find((r:any)=>r.kind==="review");
   assert.equal((await api(owner,"POST",path+"/growth",{id:request.id,status:"approved"})).status,200);
   assert.equal((await member("public",{subject:p})).body.data.reviews.length,1);
   const referral=(await member("profile")).body.data.referral;assert.ok(referral);
   for(const [key,expected] of [["friend",true],["repeat",false]] as const){
    const referred=await buy(key,{shopperToken:other,referral});
    assert.equal(referred.status,201,JSON.stringify(referred.body));
    assert.equal(!!(await pg!.query("select referral_id from storefront_attribution where sale_id=$1",[referred.body.data.saleId])).rows[0].referral_id,expected);
   }
   const {retention}=await import("../modules/storefronts/retention.js");
   await pg!.query("update customers set marketing_opt_in=true where business_id=$1",[b]);
   await pg!.query("insert into comm_providers(business_id,channel,provider_key,is_default) values($1,'email','console',true)",[b]);
   assert.equal((await member("alert",{subject:p,enabled:true})).status,400);
   await pg!.query("update inventory_stock set quantity=reserved_quantity where variant_id=$1",[variantId]);
   assert.equal((await member("alert",{subject:p,enabled:true})).status,200);
   await retention();
   const alerts=async()=>(await pg!.query("select id from comm_messages where business_id=$1 and template_key='stock_alert'",[b])).rowCount;
   assert.equal(await alerts(),0);
   await pg!.query("update inventory_stock set quantity=12 where variant_id=$1",[variantId]);
   await Promise.all([retention(),retention()]);assert.equal(await alerts(),1);
   const count=async()=>(await pg!.query("select id from comm_messages where business_id=$1 and template_key='checkout_recovery'",[b])).rowCount;
   const abandon=async()=>{await member("recovery",{enabled:true});await member("checkout");await pg!.query("update storefront_members set checkout_at=now()-interval '2 hours' where storefront_id=$1 and recovery",[id])};
   await abandon();await member("recovery",{enabled:false});await retention();assert.equal(await count(),0);
   await abandon();assert.equal((await buy("next")).status,201);await retention();assert.equal(await count(),0);
   await pg!.query("update sales set created_at=now()-interval '1 day' where origin_storefront_id=$1",[id]);
   await abandon();await Promise.all([retention(),retention()]);assert.equal(await count(),1);
   await abandon();await retention();assert.equal(await count(),1);
  });

  it("phase six normalizes BD addresses, prioritizes remote areas, scopes branches and serializes pickup capacity",async()=>{
    const {owner,b,id,path,settings,variantId}=await phaseThree("routes");
    const branch=(await pg!.query("select id from locations where business_id=$1 and is_default",[b])).rows[0].id;
    const zones=path+"/delivery-zones";
    const city=(await api(owner,"GET",zones)).body.data[0].id;
    assert.equal((await api(owner,"POST",zones,{name:"Wrong",rate:2,areas:["X"],branchId:99999999})).status,400);
    const remote=(await api(owner,"POST",zones,{name:"Remote",rate:30,remoteFee:20,areas:["Dhaka/Savar"],branchId:branch,freeThreshold:100})).body.data.id;
    const buy=async(key:string,extra={})=>internalApi("POST","/api/internal/storefront/orders",internalToken,{
     storefrontId:id,customer:{name:"Buyer",phone:"+৮৮০ ১৭১২-৩৪৫৬৭৮",division:"Dhaka",city:"Dhaka",area:"Savar",thana:"Savar",landmark:"Tower",address:"Road 1"},
     lines:[{variantId,quantity:1}],deliveryZoneId:remote,paymentMethod:"cod",reviewedTotal:120,
     reviewedLines:[{variantId,unitPrice:100}],idempotencyKey:"route-six-"+b+key,...extra});
    assert.equal((await buy("city",{deliveryZoneId:city})).status,400);
    const purchased=await buy("remote");
    assert.equal(purchased.status,201,JSON.stringify(purchased.body));
    const sale=(await pg!.query("select shipping_address,shipping_phone,delivery_fee from sales where id=$1",[purchased.body.data.saleId])).rows[0];
    assert.equal(Number(sale.delivery_fee),20);assert.match(sale.shipping_address,/Tower/);assert.equal(sale.shipping_phone,"01712345678");
    await api(owner,"PATCH",path,{storePickupEnabled:true});
    const other=(await pg!.query("insert into locations(business_id,name,location_type,status) values($1,'Second','store','active') returning id",[b])).rows[0].id;
    await settings({confirmation:"manual"});
    const pending=await buy("move");
    const move=()=>api(owner,"PATCH","/api/businesses/"+b+"/orders/"+pending.body.data.saleId+"/fulfillment-location",{locationId:other,expectedSourceId:branch});
    assert.equal((await move()).status,409);
    const otherPickup={storePickup:true,deliveryZoneId:null,pickupBranchId:other,reviewedTotal:100};
    await settings({cashAtPickup:true,pickupBranches:[{id:other,open:"00:00",cutoff:"23:59",capacity:3}]});
    assert.equal((await buy("empty-branch",otherPickup)).status,400);
    await pg!.query("insert into inventory_stock(business_id,variant_id,location_id,quantity,reserved_quantity) values($1,$2,$3,5,0)",[b,variantId,other]);
    await pg!.query("insert into inventory_batches(business_id,variant_id,location_id,batch_number,purchase_price,quantity_received,quantity_remaining) values($1,$2,$3,'SECOND',80,5,5)",[b,variantId,other]);
    const openNow=new Intl.DateTimeFormat("en-GB",{timeZone:"Asia/Dhaka",hour:"2-digit",minute:"2-digit"}).format(new Date())!=="23:59";
    if(openNow){
     const picked=await buy("second",otherPickup);
     assert.equal(picked.status,201,JSON.stringify(picked.body));
     assert.equal((await pg!.query("select reserved_quantity from inventory_stock where variant_id=$1 and location_id=$2",[variantId,other])).rows[0].reserved_quantity,1);
     assert.equal((await buy("second",{...otherPickup,pickupBranchId:branch})).status,409);
    }
    const moved=await move();
    assert.equal(moved.status,200,JSON.stringify(moved.body));
    // An identical destination is a safe replay, with only one timeline event.
    assert.equal((await move()).status,200);
    assert.equal((await api(owner,"PATCH","/api/businesses/"+b+"/orders/"+pending.body.data.saleId+"/fulfillment-location",{locationId:branch,expectedSourceId:branch})).status,409);
    assert.equal((await pg!.query("select 1 from sale_order_events where event_type='fulfillment_location_changed' and sale_id=$1",[pending.body.data.saleId])).rowCount,1);
    assert.equal((await pg!.query("select location_id from inventory_reservations where status='active' and sale_id=$1",[pending.body.data.saleId])).rows[0].location_id,other);
    const policy=(open:string,cutoff:string)=>settings({cashAtPickup:true,pickupBranches:[{id:branch,capacity:1,open,cutoff}]});
    const opts={storePickup:true,deliveryZoneId:null,pickupBranchId:branch,reviewedTotal:100};
    assert.equal((await policy("21:00","07:00")).status,400);
    const h=Number(new Intl.DateTimeFormat("en-GB",{timeZone:"Asia/Dhaka",hour:"2-digit",hourCycle:"h23"}).format(new Date()));
    assert.equal((await (h<12?policy("18:00","19:00"):policy("04:00","05:00"))).status,200);
    assert.equal((await buy("closed",opts)).status,400);
    assert.equal((await policy("00:00","23:59")).status,200);
    assert.equal((await buy("foreign",{...opts,pickupBranchId:99999999})).status,400);
    if(new Intl.DateTimeFormat("en-GB",{timeZone:"Asia/Dhaka",hour:"2-digit",minute:"2-digit"}).format(new Date())!=="23:59"){
     const results=await Promise.all([buy("pick1",opts),buy("pick2",opts)]);
     assert.deepEqual(results.map(r=>r.status).sort(),[201,400],JSON.stringify(results));
    }
  });

  it("phase six queues localized service notices once across pickup, verification and cancellation",async()=>{
    const {owner,path,place,act,settings}=await phaseThree("events");
    await api(owner,"PATCH",path,{storePickupEnabled:true});
    await settings({cashAtPickup:true,serviceChannels:["email","sms"],serviceLanguage:"en"});
    const pickup=await place("pickup",1,"cod",true);
    assert.equal((await act(pickup,"ready-for-pickup")).status,200);
    assert.equal((await act(pickup,"cancel",{reason:"Buyer cancelled"})).status,200);
    const id=await place("paid",1,"sslcommerz");
    const {verifyOrderPayment:verify}=await import("../modules/commerce/orderPayments.service.js");
    const capture=()=>verify({tranId:"ord-"+id,valId:"MOCK-VALID-T-ord-"+id+"-100"});
    await Promise.all([capture(),capture()]);
    const notices=async(n:number)=>(await pg!.query("select kind,channel,outcome from storefront_notices where sale_id=$1",[n])).rows;
    for(const kind of ["ready_for_pickup","cancelled"])assert.equal((await notices(pickup)).filter(r=>r.kind===kind).length,2);
    assert.equal((await notices(id)).filter(r=>r.kind==="payment_succeeded").length,2);
    const {sendStorefrontNotices}=await import("../modules/commerce/storefrontNotices.js");
    await sendStorefrontNotices();
    assert.ok((await notices(id)).every(r=>r.channel==="email"?r.outcome==="missing_recipient":r.outcome==="no_provider_configured"));
    await settings({serviceChannels:[]});
    assert.equal((await notices(await place("silent"))).length,0);
  });

  it("phase six traces manual delivery, repeated events, statement replay, inspection and refund",async()=>{
    const {owner,b,variantId,settings,act,orders,place}=await phaseThree("parcel");
    await pg!.query("insert into comm_providers(business_id,channel,provider_key,is_default) values($1,'sms','console',true)",[b]);
    await settings({serviceChannels:["sms"],serviceLanguage:"bn"});
    await pg!.query("update product_variants set selling_price=50000 where id=$1",[variantId]);
    const id=await place("parcel",1,"cod",false,50000);
    const parcel=(kind:string,extra={})=>act(id,"parcel",{kind,note:"Signed handover 55",...extra});
    assert.equal((await parcel("rider_assigned")).status,200);
    assert.equal((await act(id,"start-processing")).status,200);
    assert.equal((await act(id,"packages",{packageType:"box"})).status,201);
    assert.equal((await act(id,"ready-to-ship")).status,200);
    assert.equal((await act(id,"ship",{courierName:"Manual",trackingNumber:"TEST-623"})).status,200);
    for(let i=0;i<2;i++)assert.equal((await act(id,"delivery-failed",{note:"No answer"})).status,200);
    assert.equal((await parcel("reattempt")).status,200);
    assert.equal((await parcel("reattempt")).status,409);
    assert.equal((await parcel("collection_proof")).status,200);
    const delivery=await act(id,"deliver",{codCollected:true,codAmount:50000,codMethod:"cash"});
    assert.equal(delivery.status,200,JSON.stringify(delivery.body));
    const invoice=(await pg!.query("select invoice_number from sales where id=$1",[id])).rows[0].invoice_number;
    const row={provider:"Manual",reference:"ST-60",invoice,collected:50000,charges:3000,returned:0,paid:40000,evidence:"Deposit confirmation"};
    const review=(rows:unknown[])=>api(owner,"POST",orders+"/statement-review",{rows});
    const dispute=await review([{...row,reference:"ST-59",collected:49000}]);
    assert.equal(dispute.body.data.outcomes[0].state,"disputed");
    assert.equal(dispute.body.data.totals.length,0);
    const first=await review([row]);
    assert.equal(first.status,200,JSON.stringify(first.body));assert.equal(Number(first.body.data.totals[0].outstanding),7000);
    const replay=await review([row]);
    assert.equal(replay.body.data.outcomes[0].state,"duplicate");
    assert.equal(Number(replay.body.data.totals[0].outstanding),7000);
    assert.equal(replay.body.data.parcels.filter((r:any)=>r.state==="matched").length,1);
    const duplicate=await review([{...row,reference:"ST-61"}]);
    assert.equal(duplicate.body.data.outcomes[0].state,"duplicate");
    assert.equal(duplicate.body.data.totals.length,1);
    assert.equal((await review([{...row,charges:-1}])).status,400);
    assert.equal((await review([{...row,paid:90}])).status,409);
    assert.equal((await review([{...row,invoice:"unknown"}])).body.data.outcomes[0].state,"unmatched");
    assert.equal((await pg!.query("select id from sale_payments where sale_id=$1",[id])).rowCount,1);
    const item=(await pg!.query("select id from sale_items where sale_id=$1",[id])).rows[0].id;
    const inspect=(received:number)=>parcel("parcel_inspected",{fee:5,lines:[{id:item,received,damaged:1}]});
    assert.equal((await inspect(2)).status,400);assert.equal((await inspect(1)).status,200);
    const refund=await api(owner,"POST","/api/sold_products/refunds_all/"+id,{reason:"other",disposition:"restock",idempotencyKey:crypto.randomUUID()});
    assert.equal(refund.status,200,JSON.stringify(refund.body));
    const afterRefund=await api(owner,"GET",orders+"/statement-review");
    assert.equal(Number(afterRefund.body.data.parcels.find((r:any)=>r.state==="matched").refunded),50000);
    const {sendStorefrontNotices}=await import("../modules/commerce/storefrontNotices.js");
    await Promise.all([sendStorefrontNotices(),sendStorefrontNotices()]);
    const delivered=(await pg!.query("select n.kind,n.locale,m.body,m.status from storefront_notices n left join comm_messages m on m.entity_type='storefront_notice' and m.entity_id=n.id where n.sale_id=$1",[id])).rows;
    for(const kind of ["confirmed","shipped","delivery_failed","delivered","refund"])assert.equal(delivered.filter(r=>r.kind===kind).length,1,JSON.stringify(delivered));
    assert.ok(delivered.some(r=>r.status==="sent"&&r.body?.includes("অর্ডার")));
    const history=await api(owner,"GET",orders+"/"+id+"/service-updates");
    assert.equal(history.status,200);
    assert.equal(history.body.data.filter((r:any)=>r.kind==="delivery_failed").length,1);
    assert.equal(history.body.data[0].body,undefined);
  });

  it("phase five respects scheduled and sold-out visibility, collections, SEO and checkout",async()=>{
    const {owner,path,id,variantId,place,buy}=await phaseThree("schedule",1);
    const pid=(await pg!.query("select product_id from product_variants where id=$1",[variantId])).rows[0].product_id;
    const preview=(await api(owner,"POST",path+"/preview-token")).body.data.token;
    const shopper=async(extra="")=>{const r=await internalApi("GET","/api/internal/storefront/catalog?storefrontId="+id+extra,internalToken);assert.equal(r.status,200,JSON.stringify(r.body).slice(0,200));return r.body.data};
    const controls=async(data:unknown)=>api(owner,"PUT",path+"/products/"+pid,{featured:true,seoTitle:"Only here",merchandising:data});
    assert.equal((await controls({start:"2031-01-01T12:00:00.000Z",end:"2029-01-01T12:00:00.000Z"})).status,400);
    assert.equal((await controls({start:"2099-01-01T12:00:00.000Z"})).status,200);
    assert.equal((await shopper()).total,0);
    assert.notEqual((await buy("early")).status,201);
    assert.equal((await controls({collection:"Winter",description:"Just for winter",hideSoldOut:true})).status,200);
    assert.equal((await shopper("&collection=Summer")).total,0);
    const item=(await shopper("&collection=Winter")).products[0];
    assert.equal(item.description,"Just for winter");assert.equal(item.seoTitle,"Only here");
    assert.deepEqual((await shopper("&sitemap=1")).ids,[pid]);
    const check=await api(owner,"GET",path+"/catalog?availability=available");
    assert.equal(check.body.data.rows[0].variants[0].offer.stock,1);
    assert.equal((await api(owner,"GET",path+"/catalog?promotion="+variantId)).status,200);
    await api(owner,"POST",path+"/unpublish");
    const draft=await shopper("&preview="+preview);
    assert.equal(draft.total,1);
    const config=(await internalApi("GET","/api/internal/storefront/config?storefrontId="+id+"&preview="+preview,internalToken)).body.data;
    assert.equal(config.storefront.flags.analyticsEnabled,false);
    assert.equal(config.storefront.flags.searchIndexingEnabled,false);
    await api(owner,"POST",path+"/publish");
    await place("last");
    assert.equal((await shopper()).total,0);
    assert.deepEqual((await shopper("&sitemap=1")).ids,[]);
  });

  it("phase five serial COD and pickup require actual units and link warranties and returns",async()=>{
    const {owner,b,path,settings,variantId,place,buy,act,sale,balance}=await phaseThree("serialops",3);
    const pid=(await pg!.query("select product_id from product_variants where id=$1",[variantId])).rows[0].product_id;
    await pg!.query("update products set tracking_type='serial' where id=$1",[pid]);
    await pg!.query("insert into product_warranty_configs(business_id,product_id,duration) values($1,$2,12)",[b,pid]);
    await pg!.query("insert into serial_numbers(business_id,variant_id,batch_id,location_id,serial_number) select business_id,variant_id,id,location_id,'SKU-'||n from inventory_batches cross join generate_series(1,3)n where variant_id=$1",[variantId]);
    assert.notEqual((await buy("blocked")).status,201);
    assert.equal((await api(owner,"PATCH",path,{serialSalesEnabled:true,storePickupEnabled:true})).status,200);
    await settings({cashAtPickup:true});
    assert.notEqual((await buy("prepaid",1,"sslcommerz")).status,201);
    const id=await place("manual");
    const scan=async(n:number,value:string)=>({serials:{[(await pg!.query("select id from sale_items where sale_id=$1",[n])).rows[0].id]:[value]}});
    assert.equal((await sale(id)).status,"pending");
    assert.equal((await act(id,"confirm")).status,409);
    assert.equal((await act(id,"confirm",await scan(id,"BAD"))).status,409);
    const confirm=await scan(id,"SKU-1");
    const result=await act(id,"confirm",confirm);
    assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal((await act(id,"confirm",confirm)).status,200);
    assert.deepEqual(await balance(),{quantity:2,held:0});
    assert.equal((await pg!.query("select id from customer_warranties where sale_id=$1 and serial_id is not null",[id])).rowCount,1);
    const next=await place("other");
    assert.equal((await act(next,"confirm",await scan(next,"SKU-1"))).status,409);
    await act(next,"cancel",{reason:"No serial"});
    const pick=await place("collect",1,"cod",true);
    assert.equal((await act(pick,"ready-for-pickup")).status,200);
    const code=(await pg!.query("select pickup_code from sales where id=$1",[pick])).rows[0].pickup_code;
    const pickup=await act(pick,"confirm-pickup",{code,cashReceived:true,...await scan(pick,"SKU-2")});
    assert.equal(pickup.status,200,JSON.stringify(pickup.body));
    const refund=await api(owner,"POST","/api/sold_products/refunds_all/"+id,{reason:"other",disposition:"restock",idempotencyKey:crypto.randomUUID()});
    assert.equal(refund.status,200,JSON.stringify(refund.body));
    assert.equal((await pg!.query("select status from serial_numbers where business_id=$1 and serial_number='SKU-1'",[b])).rows[0].status,"in_stock");
    assert.deepEqual(await balance(),{quantity:2,held:0});
  });

  it("phase five saves one editor, protects unpublished pages and restores a snapshot without reverting inventory",async()=>{
    const {owner,id,path,place,balance}=await phaseThree("snap");
    const current=async()=>(await api(owner,"GET",path)).body.data;
    const live=async()=>(await internalApi("GET","/api/internal/storefront/config?storefrontId="+id,internalToken)).body.data;
    const original=await current();
    const patch=(color:string)=>api(owner,"PATCH",path+"/draft-config",{expectedRevision:original.designRevision,draftConfig:{...original.draftConfig,tokens:{...original.draftConfig.tokens,primaryColor:color}}});
    assert.deepEqual((await Promise.all([patch("#112233"),patch("#556677")])).map(r=>r.status).sort(),[200,409]);
    assert.equal((await api(owner,"PATCH",path+"/draft-config",{draftConfig:original.draftConfig})).status,409);
    assert.equal((await api(owner,"POST",path+"/publish",{expectedRevision:original.designRevision})).status,409);
    assert.equal((await api(owner,"POST",path+"/pages",{slug:"returns",title:"Returns",blocks:[],isPublished:true})).status,201);
    await api(owner,"PATCH",path,{seo:{title:"Updated title"}});
    assert.equal((await live()).pages.length,0);
    assert.equal((await api(owner,"POST",path+"/publish")).status,200);
    assert.equal((await live()).pages.length,1);
    assert.equal((await live()).storefront.seo.title,"Updated title");
    await place("snap-order");
    const before=await balance();
    assert.equal((await api(owner,"POST",path+"/versions/"+original.publishedVersionId+"/restore")).status,200);
    assert.equal((await live()).pages.length,0);
    assert.deepEqual((await live()).storefront.seo,original.seo);
    assert.equal((await current()).changed,true);
    assert.deepEqual(await balance(),before);
    await pg!.query("update storefront_publish_versions set pages=null where id=$1",[original.publishedVersionId]);
    assert.equal((await api(owner,"POST",path+"/versions/"+original.publishedVersionId+"/restore")).status,200);
    assert.equal((await live()).pages.length,0);
  });

  it("phase five traverses 20000 products and retries only a failed row",async()=>{
    const {owner,b,path}=await phaseThree("large");
    await pg!.query("insert into products(business_id,name,product_type,tracking_type,status) select $1,'Large catalog '||n,'physical','none','active' from generate_series(1,20000)n",[b]);
    const url=path+"/catalog";
    const get=async(search:string)=>{const r=await api(owner,"GET",url+"?search=Large&"+search);assert.equal(r.status,200,JSON.stringify(r.body).slice(0,200));return r.body.data};
    const ids:number[]=await get("mode=ids&status=hidden");
    assert.equal(ids.length,20000);
    const seen:number[]=[];
    for(let i=1;i<=200;i++)seen.push(...(await get("size=100&page="+i+"&mode=export")).rows.map((r:any)=>r.id));
    assert.deepEqual(seen,ids);assert.equal(new Set(seen).size,20000);
    const catalog=await get("page=1&completeness=incomplete");
    assert.equal(catalog.total,20000);
    const first=ids[0]!,last=ids.at(-1)!;
    const send=async(items:unknown[])=>{const r=await api(owner,"POST",url,{items});assert.equal(r.status,200,JSON.stringify(r.body));return r.body.data};
    const updated:number[]=[];
    for(let i=0;i<ids.length;i+=100){
      const batch=await send(ids.slice(i,i+100).map(id=>({id,patch:{published:false}})));
      assert.equal(batch.some((r:any)=>r.error),false);
      updated.push(...batch.map((r:any)=>r.id));
    }
    assert.deepEqual(updated,ids);
    assert.deepEqual(await get("mode=ids&status=hidden"),ids);
    const result=await send([{id:first,patch:{featured:true,merchandising:{collection:"Summer"}}},{id:last,patch:{published:true}}]);
    assert.deepEqual(result.filter((r:any)=>r.error).map((r:any)=>r.id),[last]);
    await pg!.query("insert into product_variants(business_id,product_id,sku,selling_price,status) values($1,$2,'LARGE-TEST',200,'active')",[b,last]);
    assert.deepEqual(await send([{id:last,patch:{published:true}}]),[{id:last}]);
    assert.deepEqual(await get("mode=ids&status=published"),[last]);
    assert.equal((await get("mode=ids&status=hidden")).length,19999);
    assert.equal((await get("page=1")).rows[0].merchandising.collection,"Summer");
  });

  it("daily workspace keeps queues, reporting periods, draft changes and delegated access separate",async()=>{
    await (await import("../rbac/seed.js")).ensureRbacSeed();
    const {owner,b,id,path,settings,place,orders,variantId}=await phaseThree("workspace",5);
    const list=async()=>api(owner,"GET",path.slice(0,path.lastIndexOf("/"))+"?workspace=1");
    const details=async(user=owner)=>(await api(user,"GET",path)).body.data;
    const first=await list();
    assert.equal(first.status,200,JSON.stringify(first.body));
    assert.equal(first.body.data.stores[0].id,id);
    assert.equal(first.body.data.stores[0].purchasable,1);
    assert.equal(first.body.data.stores[0].changed,false);
    assert.equal(first.body.data.access.manage,true);
    await place("accepted");
    await settings({confirmation:"manual"});
    const pending=await place("pending");
    const data=await details();
    assert.equal(data.readiness.lowStock.length,1);
    assert.deepEqual(data.queues,{open:2,dispatch:1,confirmation:1,pickup:0,cod:1,codDue:100,returns:0,failed:0});
    const filter=orders+"?storefrontId="+id+"&queue=";
    assert.equal((await api(owner,"GET",filter+"confirmation")).body.orders[0].id,pending);
    for(const key of ["open","dispatch","confirmation","returns","cod","pickup","failed"]) {
      assert.equal((await api(owner,"GET",filter+key)).body.total,data.queues[key],key);
    }
    assert.equal((await api(owner,"GET",filter+"invalid")).status,400);
    const today=(await api(owner,"GET",path+"/analytics?days=1")).body.data;
    const prior=(await api(owner,"GET",path+"/analytics?days=1&period=previous")).body.data;
    assert.equal(today.orders,2);assert.equal(prior.orders,0);assert.ok(prior.to<today.from);
    const staff=async(name:string,permissionKeys:string[])=>{
      const role=await api(owner,"POST","/api/roles",{name,permissionKeys:["storefront.view",...permissionKeys]});
      assert.equal(role.status,201,JSON.stringify(role.body));
      const location=(await pg!.query("select location_id from inventory_stock where variant_id=$1",[variantId])).rows[0].location_id;
      const credentials={email:crypto.randomUUID()+"@example.com",password:"secure-test-only-42"};
      const user=await api(owner,"POST","/api/users",{fullName:name,...credentials,roleIds:[role.body.data.id],locationIds:[location]});
      assert.equal(user.status,201,JSON.stringify(user.body));
      const login=await fetch(baseUrl+"/api/auth/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(credentials)});
      const loginData=await login.json();
      assert.ok(loginData.accessToken);
      return {token:loginData.accessToken,businessId:b,userId:loginData.user.id,email:credentials.email};
    };
    const catalog=await staff("Catalog editor",["products.view","products.edit"]);
    const product=(await pg!.query("select product_id from product_variants where id=$1",[variantId])).rows[0].product_id;
    assert.equal((await api(catalog,"PUT",path+"/products/"+product,{published:true})).status,200);
    assert.equal((await api(catalog,"POST",path+"/publish")).status,403);
    const finance=await staff("Finance viewer",["orders.view","finance.overview.view"]);
    assert.equal((await details(finance)).queues.codDue,100);
    assert.equal((await details(finance)).operations,undefined);
    assert.equal((await api(finance,"GET",path+"/analytics?days=1")).status,200);
    assert.equal((await api(finance,"POST",path+"/unpublish")).status,403);
    const cashier=await staff("Collection clerk",["orders.view","orders.mark_paid"]);
    assert.equal((await details(cashier)).access.reports,false);
    assert.equal((await api(cashier,"GET",path+"/analytics")).status,403);
    assert.equal((await api(cashier,"POST",orders+"/"+pending+"/mark-paid",{method:"cash"})).status,409);
    const design=await staff("Draft author",["storefront.design"]);
    const patch={draftConfig:{...data.draftConfig,tokens:{...data.draftConfig.tokens,primaryColor:"#ab1234"}}};
    assert.equal((await api(design,"PATCH",path+"/draft-config",patch)).status,200);
    assert.equal((await api(design,"POST",path+"/preview-token")).status,200);
    assert.equal((await api(design,"POST",path+"/publish")).status,403);
    assert.equal((await api(design,"POST",path+"/versions/1/restore")).status,403);
    assert.equal((await list()).body.data.stores[0].changed,true);
    assert.equal((await details(design)).queues,null);
    const packing=await staff("Packing team",["orders.view","orders.process","orders.pack"]);
    const scoped=await details(packing);
    assert.equal(scoped.access.manage,false);assert.equal(scoped.access.design,false);
    assert.equal(scoped.queues.codDue,null);
    assert.equal((await api(packing,"GET",path+"/analytics")).status,403);
    assert.equal((await api(packing,"PATCH",path+"/draft-config",patch)).status,403);
    assert.equal((await api(packing,"POST",path+"/publish")).status,403);
    assert.equal((await api(packing,"POST",orders+"/"+pending+"/mark-paid",{method:"cash"})).status,403);
    const dispatch=await api(packing,"GET",filter+"dispatch");
    assert.equal(dispatch.body.total,1);
    assert.equal((await api(packing,"POST",orders+"/"+dispatch.body.orders[0].id+"/start-processing")).status,200);
    assert.equal((await api(owner,"POST",path+"/publish")).status,200);
    assert.equal((await details()).changed,false);
    const failed=await place("failed",1,"sslcommerz");
    await pg!.query("update online_order_payments set status='failed' where sale_id=$1",[failed]);
    assert.equal((await details()).queues.failed,1);
    assert.equal((await api(owner,"GET",filter+"failed")).body.orders[0].id,failed);
    assert.equal((await api(owner,"POST",path+"/unpublish")).status,200);
    assert.equal((await details()).status,"draft");
  });

  it("honours pickup deadlines, releases once and records exception decisions",async()=>{
    const {owner,path,settings,place,act,balance,queue}=await phaseThree("timers");
    assert.equal((await api(owner,"PATCH",path,{storePickupEnabled:true})).status,200);
    assert.equal((await settings({cashAtPickup:true,holdHours:2,readyHours:3,pickupHours:"10-18",pickupInstructions:"Desk",preparationMinutes:15})).status,200);
    const id=await place("pickup",1,"cod",true);
    const hours=async()=>Number((await pg!.query("select round(extract(epoch from pickup_expires_at-now())/3600) as hours from sales where id=$1",[id])).rows[0].hours);
    assert.equal(await hours(),2);
    assert.equal((await act(id,"ready-for-pickup")).status,200);
    assert.equal(await hours(),3);
    const {sweepExpiredPickups}=await import("../modules/commerce/pickup.service.js");
    const future=new Date(Date.now()+4*3600000);
    await sweepExpiredPickups(future);
    await sweepExpiredPickups(future);
    assert.deepEqual(await balance(),{quantity:12,held:0});
    assert.ok((await queue()).some(r=>r.id===id&&r.kind==="expired_pickup"));
    assert.equal((await act(id,"exceptions",{kind:"expired_pickup",action:"acknowledge",note:"Buyer notified"})).status,200);
    assert.ok(!(await queue()).some(r=>r.id===id));
    const cod=await place("short");
    await pg!.query("update sales set due_amount=due_amount-1 where id=$1",[cod]);
    assert.ok((await queue()).some(r=>r.id===cod&&r.kind==="totals_mismatch"));
    assert.equal((await act(cod,"exceptions",{kind:"totals_mismatch",action:"escalate",note:"Check short collection"})).status,200);
    assert.ok((await queue()).some(r=>r.id===cod));
  });

  it("serializes connected POS against hosted checkout and rejects offline replay against reserved stock",async()=>{
    const {owner,b,variantId,buy,settings,place,balance,act}=await phaseThree("race",1);
    const base={saleDate:new Date(),customerId:null,discount:null,vatPercent:0,
      items:[{variantId,quantity:1,unitPrice:100,discount:null}],payments:[{method:"cash" as const,amount:100}]};
    const {createSale}=await import("../modules/sales/sales.service.js");
    const batch=(await pg!.query("select id,location_id from inventory_batches where variant_id=$1",[variantId])).rows[0];
    await settings({confirmation:"manual"});
    const held=await place("held");
    await assert.rejects(createSale(b,batch.location_id,owner.userId,{...base,items:[{...base.items[0]!,batchId:batch.id}]},null,{channel:"offline",allowNegativeStock:true}),{code:"ONLINE_STOCK_HELD"});
    assert.deepEqual(await balance(),{quantity:1,held:1});
    await act(held,"cancel",{reason:"Release test"});
    await settings({confirmation:"automatic"});
    const outcomes=await Promise.all([api(owner,"POST","/api/sales",base),buy("race")]);
    assert.equal(outcomes.filter(r=>r.status===201).length,1,JSON.stringify(outcomes));
    assert.ok(outcomes.some(r=>[400,404,409].includes(r.status)),JSON.stringify(outcomes));
    assert.deepEqual(await balance(),{quantity:0,held:0});
    assert.equal((await pg!.query("select 1 from sales where business_id=$1 and status='completed'",[b])).rowCount,1);
  });

  it("gates launch, reconciles 10 minus 4, revalidates live settings and isolates test checkout", async () => {
    const owner = await createOwnerCtx("SFP Readiness");
    const b = owner.businessId, root="/api/businesses/"+b;
    await api(owner,"PATCH",root+"/mode",{mode:"omnichannel"});
    await setBusinessPlan(b,{features:{hostedStorefront:true}});
    const id = (await api(owner,"POST",root+"/storefronts",{name:"Readiness shop",themeId:"cornerstone-general",subdomain:"sfp-ready"})).body.data.id;
    const path = root+"/storefronts/"+id;
    const health = async () => (await api(owner,"GET",path)).body.data.readiness;
    const publish = () => api(owner,"POST",path+"/publish");
    const get = async (route:string) => (await internalApi("GET","/api/internal/storefront/"+route+"?storefrontId="+id,internalToken)).body.data;
    assert.equal((await publish()).status,400);
    assert.equal((await health()).ready,false);
    const ids:number[]=[];
    for (let i=0;i<10;i++) {
      const pid=await stockedProduct(b);
      ids.push(pid);
      assert.equal((await api(owner,"PUT",path+"/products/"+pid,{published:true})).status,200);
    }
    assert.equal((await health()).published,10);
    for (const pid of ids.slice(0,4)) await api(owner,"PUT",path+"/products/"+pid,{published:false});
    const serial = await stockedProduct(b);
    await pg!.query("UPDATE products SET tracking_type='serial' WHERE id=$1",[serial]);
    assert.equal((await api(owner,"PUT",path+"/products/"+serial,{published:true})).status,400);
    assert.equal((await publish()).status,400);
    const zones = path+"/delivery-zones";
    assert.equal((await api(owner,"POST",zones,{name:"empty",areas:["  "],rate:10})).status,400);
    const zone = (await api(owner,"POST",zones,{name:"City",areas:["New Town"],rate:50,freeThreshold:200})).body.data.id;
    assert.equal((await publish()).status,400);
    await api(owner,"PUT",path+"/payment-methods",{methods:[{method:"cod",enabled:true}]});
    const h=await health();
    assert.deepEqual([h.published,h.purchasable,h.soldOut,h.ready],[6,6,0,true]);
    assert.equal((await api(owner,"GET",root+"/storefronts")).body.data[0].publishedProductCount,6);
    assert.equal((await api(owner,"GET",path+"/products")).body.data.filter((r:any)=>r.published).length,6);
    assert.equal((await publish()).status,200);
    assert.equal((await get("catalog")).total,6);
    await pg!.query("update storefront_domains set status='pending' where storefront_id=$1 and kind='subdomain'",[id]);
    assert.equal((await health()).ready,false);
    await pg!.query("update storefront_domains set status='verified' where storefront_id=$1 and kind='subdomain'",[id]);
    const variantId=h.sample.id;
    const lines=[{variantId,quantity:1}];
    const input={lines,storePickup:false,paymentMethod:"cod",deliveryZoneId:zone,city:"Dhaka",area:" new  TOWN "};
    const simulate=(extra={})=>api(owner,"POST",path+"/test-checkout",{...input,...extra});
    const post=async(extra={})=>{
      const res=await fetch(baseUrl+"/api/internal/storefront/orders",{method:"POST",headers:{"Content-Type":"application/json","x-internal-token":internalToken},
        body:JSON.stringify({...input,storefrontId:id,customer:{name:"Tester",phone:"01712345678",address:"Road 1",city:"Dhaka",area:input.area},
          reviewedTotal:150,reviewedLines:[{variantId,unitPrice:100}],idempotencyKey:"sfp-phase2-accept",...extra})});
      return {status:res.status,body:await res.json()};
    };
    const snapshot=async()=> (await pg!.query(`SELECT quantity,reserved_quantity,
      (SELECT count(*) FROM sales WHERE business_id=$1) sales,
      (SELECT count(*) FROM inventory_reservations WHERE business_id=$1) holds,
      (SELECT count(*) FROM journal_entries WHERE business_id=$1) entries,
      (SELECT count(*) FROM online_order_payments WHERE storefront_id=$3) payments,
      (SELECT count(*) FROM storefront_analytics_events WHERE storefront_id=$3) events
      FROM inventory_stock WHERE business_id=$1 AND variant_id=$2`,[b,variantId,id])).rows[0];
    const before=await snapshot();
    const foreign=await createOwnerCtx("SFP Readiness Foreign");
    const foreignTest=await api(foreign,"POST","/api/businesses/"+foreign.businessId+"/storefronts/"+id+"/test-checkout",input);
    assert.equal(foreignTest.status,404);
    const hidden=(await pg!.query("select id from product_variants where product_id=$1",[ids[0]])).rows[0].id;
    assert.equal((await post({lines:[{variantId:hidden,quantity:1}]})).status,400);
    await pg!.query("update product_variants set selling_price=0 where id=$1",[variantId]);
    assert.equal((await simulate()).status,400);
    await pg!.query("update product_variants set selling_price=100 where id=$1",[variantId]);
    const test=await simulate();
    assert.equal(test.status,200,JSON.stringify(test.body));
    assert.deepEqual([test.body.data.test,test.body.data.total],[true,150]);
    assert.equal((await simulate({lines:[{variantId,quantity:2}]})).body.data.total,200);
    assert.equal((await simulate({area:"Other"})).status,400);
    assert.equal((await simulate({lines:[{variantId,quantity:11}]})).status,400);
    assert.equal((await post({reviewOnly:true})).body.data.rows[0].reason,null);
    assert.equal((await post({deliveryZoneId:99999999})).status,400);
    assert.equal((await post({paymentMethod:"sslcommerz"})).status,400);
    const methods=async(cod:boolean,online:boolean)=>api(owner,"PUT",path+"/payment-methods",{methods:[
      {method:"cod",enabled:cod},{method:"sslcommerz",enabled:online}]});
    await methods(false,false);
    assert.equal((await health()).ready,false);
    assert.deepEqual((await get("config")).paymentMethods,[]);
    assert.equal((await get("catalog")).products[0].variants[0].availability,0);
    assert.equal((await post()).status,400);
    const version=(await api(owner,"GET",path+"/versions")).body.data[0].id;
    assert.equal((await api(owner,"POST",path+"/versions/"+version+"/restore")).status,400);
    assert.equal((await api(owner,"GET",path)).body.data.status,"published");
    await methods(true,true);
    assert.equal((await simulate({paymentMethod:"sslcommerz"})).body.data.test,true);
    const env=(await import("../config/env.js")).env;
    const saved={paymentProvider:env.paymentProvider,sslcommerzStoreId:env.sslcommerzStoreId};
    try {
      Object.assign(env,{paymentProvider:"sslcommerz",sslcommerzStoreId:""});
      assert.deepEqual((await get("config")).paymentMethods.map((m:any)=>m.method),["cod"]);
      await methods(false,true);
      assert.equal((await health()).ready,false);
      assert.equal((await publish()).status,400);
    } finally {Object.assign(env,saved)}
    await methods(true,false);
    await api(owner,"PATCH",zones+"/"+zone,{rate:80});
    const change=await post();
    assert.equal(change.status,409,JSON.stringify(change.body));
    assert.equal(change.body.quote.total,180);
    assert.equal((await post({reviewedTotal:180,reviewedLines:[{variantId,unitPrice:90}]})).status,409);
    assert.deepEqual(await snapshot(),before);
    assert.equal((await post({reviewedTotal:180,reviewedLines:[{variantId,unitPrice:100}]})).status,201);
    assert.equal(Number((await snapshot()).quantity),9);
    const provider=(await import("../services/payments/index.js")).getPaymentProvider();
    const initiate=provider.initiateSession;
    await methods(true,true);
    try {
      provider.initiateSession=async()=>{throw new Error("simulated outage")};
      const failure=await post({reviewedTotal:180,idempotencyKey:"phase-two-failure",paymentMethod:"sslcommerz",returnOrigin:"https://sfp-ready.ezpos.store"});
      assert.equal(failure.body.code,"GATEWAY_UNAVAILABLE",JSON.stringify(failure.body));
      assert.deepEqual((await get("config")).paymentMethods.map((m:any)=>m.method),["cod"]);
      assert.equal(Number((await snapshot()).reserved_quantity),0);
      assert.equal(Number((await snapshot()).quantity),9);
      const failed=(await pg!.query("select s.status,p.status as payment from sales s join online_order_payments p on p.sale_id=s.id where p.storefront_id=$1",[id])).rows[0];
      assert.deepEqual(failed,{status:"cancelled",payment:"failed"});
    } finally {provider.initiateSession=initiate}
    await pg!.query("update inventory_stock set quantity=1 where variant_id=$1",[variantId]);
    const race=await Promise.all(["a","b"].map(k=>post({reviewedTotal:180,idempotencyKey:"phase-two-race-"+k})));
    assert.equal(race.filter(r=>r.status===201).length,1);
    assert.ok(race.some(r=>[400,409].includes(r.status) && !r.body.quote));
    assert.equal(Number((await snapshot()).quantity),0);
    assert.equal((await health()).soldOut,1);
    assert.equal((await post({reviewOnly:true})).body.data.rows[0].reason,"Sold out");
    await pg!.query("update product_variants set status='inactive' where id=$1",[variantId]);
    assert.equal((await simulate()).status,400);
  });

  it("requires a compatible branch, product and payment together for pickup-only launch",async()=>{
    const owner=await createOwnerCtx("SFP Pickup Readiness");
    const b=owner.businessId,root="/api/businesses/"+b;
    await api(owner,"PATCH",root+"/mode",{mode:"omnichannel"});
    await setBusinessPlan(b,{features:{hostedStorefront:true}});
    const path=root+"/storefronts/"+(await api(owner,"POST",root+"/storefronts",{name:"Pickup only",themeId:"cornerstone-general",subdomain:"sfp-ready-pickup"})).body.data.id;
    const parent=await seedVariantWithStock(b,5), component=await seedVariantWithStock(b,4);
    const pid=(await pg!.query("select product_id from product_variants where id=$1",[parent])).rows[0].product_id;
    await api(owner,"PUT",path+"/products/"+pid,{published:true});
    await api(owner,"PATCH",path,{storePickupEnabled:true});
    const publish=()=>api(owner,"POST",path+"/publish");
    assert.equal((await publish()).status,400);
    await api(owner,"PUT",path+"/payment-methods",{methods:[{method:"cod",enabled:true,cashAtPickup:true}]});
    await pg!.query("insert into bom_components(business_id,parent_variant_id,component_variant_id,quantity) values($1,$2,$3,2)",[b,parent,component]);
    assert.equal((await publish()).status,400);
    const zone=(await api(owner,"POST",path+"/delivery-zones",{name:"Central",areas:["Dhaka"],rate:10})).body.data.id;
    const componentPid=(await pg!.query("select product_id from product_variants where id=$1",[component])).rows[0].product_id;
    await api(owner,"PUT",path+"/products/"+componentPid,{published:true});
    const testCart={city:"Dhaka",deliveryZoneId:zone,storePickup:false,paymentMethod:"cod"};
    assert.equal((await api(owner,"POST",path+"/test-checkout",{...testCart,lines:[{variantId:parent,quantity:2}]})).status,200);
    assert.equal((await api(owner,"POST",path+"/test-checkout",{...testCart,lines:[{variantId:parent,quantity:2},{variantId:component,quantity:1}]})).status,400);
    await api(owner,"DELETE",path+"/delivery-zones/"+zone);
    await api(owner,"PUT",path+"/products/"+componentPid,{published:false});
    await pg!.query("delete from bom_components where parent_variant_id=$1",[parent]);
    await pg!.query("update locations set status='inactive' where business_id=$1",[b]);
    assert.equal((await publish()).status,400);
    await pg!.query("update locations set status='active' where business_id=$1",[b]);
    assert.equal((await publish()).status,200);
    const test=await api(owner,"POST",path+"/test-checkout",{lines:[{variantId:parent,quantity:2}],storePickup:true,paymentMethod:"cod"});
    assert.equal(test.body.data.total,200);
  });

  it("isolates two stores, deduplicates sessions and reconciles actual checkout, refunds and collections", async () => {
    const owner = await createOwnerCtx("SFP Phase One");
    const b = owner.businessId;
    const root = `/api/businesses/${b}`;
    await api(owner,"PATCH",root+"/mode",{ mode:"omnichannel" });
    await setBusinessPlan(b,{ features:{ hostedStorefront:true, storefrontAnalytics:true, advancedReports:true, exports:true }, limits:{maxStorefronts:2} });
    const v = await seedVariantWithStock(b, 20);
    const product = (await pg!.query("select product_id from product_variants where id=$1",[v])).rows[0].product_id;
    async function store(name:string) {
      const path = root + "/storefronts";
      const id = (await api(owner,"POST",path,{name,themeId:"cornerstone-general",subdomain:"sfp-p1-"+name})).body.data.id;
      const base = path + "/" + id;
      await api(owner,"PATCH",base,{analyticsEnabled:true});
      await api(owner,"PUT",base+"/products/"+product,{published:true});
      const zone = (await api(owner,"POST",base+"/delivery-zones",{name:"Dhaka",areas:["Dhaka"],rate:60})).body.data.id;
      await api(owner,"PUT",base+"/payment-methods",{methods:[{method:"cod",enabled:true}]});
      assert.equal((await api(owner,"POST",base+"/publish")).status,200);
      return {id,zone,base};
    }
    const a = await store("alpha"), other = await store("beta");
    const session = crypto.randomUUID();
    const post = async (route:string, body:object) => {
      const res = await fetch(baseUrl+"/api/internal/storefront/"+route,{
        method:"POST",headers:{"Content-Type":"application/json","x-internal-token":internalToken}, body:JSON.stringify(body)
      });
      return {status:res.status,body:await res.json() as any};
    };
    const analytics = async (base:string) => (await api(owner,"GET",base+"/analytics?days=1")).body.data;
    for (const id of [a.id, other.id]) {
      for (const eventType of ["visit","add_to_cart","checkout_start"]) {
        const event = {storefrontId:id, eventType, visitorRef:session,eventId:crypto.randomUUID()};
        await post("analytics",event);
        await post("analytics",event);
      }
    }
    const checkout = (shop:typeof a,key:string) => post("orders",{
      storefrontId:shop.id, storefrontSession:session, paymentMethod:"cod", deliveryZoneId:shop.zone, reviewedTotal:160, reviewedLines:[{variantId:v,unitPrice:100}],
      customer:{name:"Test",phone:"01712345678",address:"Road 1",city:"Dhaka"},
      lines:[{variantId:v,quantity:1}],idempotencyKey:key,
    });
    const first = await checkout(a,"phase-one-order-1");
    assert.equal(first.status,201,JSON.stringify(first.body));
    assert.equal((await checkout(a,"phase-one-order-1")).body.data.duplicated,true);
    assert.equal((await checkout(a,"phase-one-order-2")).status,201);
    const total = await analytics(a.base);
    assert.deepEqual([total.orders,total.revenue,total.shipping,total.placedValue,total.collected,total.outstanding],
      [2,200,120,320,0,320]);
    assert.deepEqual([total.tracked.sessions,total.tracked.addToCarts,total.tracked.checkoutStarts,total.tracked.orders,total.conversionRate],
      [1,1,1,2,100]);
    const empty = await analytics(other.base);
    assert.deepEqual([empty.orders,empty.revenue,empty.bestSellers,empty.conversionRate],[0,0,[],0]);
    const orderId = first.body.data.saleId;
    const exportPath = "/api/export/sales-lines?from="+total.from+"&to="+total.to+"&storefrontId=";
    assert.equal((await api(owner,"GET",exportPath+a.id)).body.trim().split("\r\n").length,3);
    assert.equal((await api(owner,"GET",exportPath+other.id)).body.trim().split("\r\n").length,1);
    const orderPath = root+"/orders";
    const list = (await api(owner,"GET",orderPath+"?storefrontId="+a.id)).body;
    assert.equal(list.total,2);
    assert.equal(list.orders[0].originStorefrontId,a.id);
    assert.equal((await api(owner,"GET",orderPath+"/"+orderId)).body.data.originStorefrontId,a.id);
    assert.equal((await api(owner,"GET",orderPath+"/summary?storefrontId="+other.id)).body.data.total,0);
    assert.equal((await api(owner,"GET",orderPath+"?storefrontId=unattributed")).body.total,0);
    const finance = "/api/reports/online-profitability/summary?storefrontId=";
    assert.equal((await api(owner,"GET",finance+a.id)).body.data.netProductSales,200);
    assert.equal((await api(owner,"GET",finance+other.id)).body.data.netProductSales,0);
    // Simulate separate collection rows on an already-confirmed COD order.
    await pg!.query("insert into sale_payments(business_id,sale_id,amount,payment_method) values ($1,$2,60,'cash'),($1,$2,100,'cash')",[b,orderId]);
    await pg!.query("update sales set payment_status='paid',due_amount=0 where id=$1",[orderId]);
    const collected = await analytics(a.base);
    assert.equal(collected.collected,160);
    assert.equal(collected.campaigns[0].collected,160);
    await pg!.query("insert into sale_refunds(business_id,sale_id,refund_total) values ($1,$2,25),($1,$2,15)",[b,orderId]);
    const net = await analytics(a.base);
    assert.equal(net.netSalesIncludingShipping, net.revenue + net.shipping);
    assert.deepEqual([net.refunds,net.revenue,net.collected,net.paidConversionRate],[40,160,160,100]);
    // One microsecond before midnight belongs to today. An exact midnight
    // collection is part of tomorrow in both the cash and campaign totals.
    await pg!.query(`insert into sale_payments(business_id,sale_id,amount,payment_method,payment_date)
      select $1,$2,amount,'cash',((($3::date+1)::timestamp at time zone b.timezone) at time zone 'UTC') - lag_by
      from businesses b cross join (values (11,interval '1 microsecond'),(19,interval '0')) x(amount,lag_by)
      where b.id=$1`,[b,orderId,total.to]);
    const boundary = await analytics(a.base);
    assert.deepEqual([boundary.collected,boundary.campaigns[0].collected],[171,171]);
    await api(owner,"PATCH",other.base,{analyticsEnabled:false});
    const untracked = await checkout(other,"phase-one-order-3");
    assert.equal(untracked.status,201);
    assert.equal((await analytics(other.base)).conversionRate,null);
    const row = (await pg!.query("select origin_storefront_id,storefront_session from sales where id=$1",[untracked.body.data.saleId])).rows[0];
    assert.deepEqual(row,{origin_storefront_id:other.id,storefront_session:null});
  });

  it("uses business midnight for orders and exports and measures conversion per store", async () => {
    const owner = await createOwnerCtx("SFP Store rollups");
    const b = owner.businessId;
    const root = `/api/businesses/${b}`;
    await setBusinessPlan(b,{ features:{ hostedStorefront:true, storefrontAnalytics:true, exports:true, advancedReports:true } });
    await pg!.query("update businesses set timezone='Asia/Dhaka' where id=$1",[b]);
    const ids:number[] = [];
    for (const [name,visits,orders,rate] of [["north",1000,20,2],["south",100,5,5]] as const) {
      const id = (await api(owner,"POST",root+"/storefronts",{name,themeId:"cornerstone-general",subdomain:"sfp-p1-"+name})).body.data.id;
      ids.push(id);
      const base = root+"/storefronts/"+id;
      await api(owner,"PATCH",base,{analyticsEnabled:true});
      await prepareStore(owner,id);
      await api(owner,"POST",base+"/publish");
      await pg!.query(`insert into storefront_analytics_events(storefront_id,event_type,visitor_ref)
        select $1,'visit',md5(n::text)::uuid::text from generate_series(1,$2::int) n`,[id,visits]);
      await pg!.query(`insert into sales(business_id,channel,origin_storefront_id,storefront_session,status,final_total,created_at)
        select $1,'custom_storefront',$2,md5(n::text)::uuid,'completed',100,
          date_trunc('day',now() at time zone 'Asia/Dhaka') at time zone 'Asia/Dhaka'
        from generate_series(1,$3::int) n`,[b,id,orders]);
      await pg!.query(`insert into sales(business_id,channel,origin_storefront_id,status,final_total,created_at)
        values($1,'custom_storefront',$2,'completed',1000,
          (date_trunc('day',now() at time zone 'Asia/Dhaka') at time zone 'Asia/Dhaka') - interval '1 microsecond')`,[b,id]);
      const metrics = (await api(owner,"GET",base+"/analytics?days=1")).body.data;
      assert.deepEqual([metrics.conversionRate,metrics.orders,metrics.revenue],[rate,orders,100*orders]);
      assert.equal(metrics.deliveredConversionRate, 0);
      // Returns without a customer handoff (e.g. returned by courier) must stay out of this funnel.
      await pg!.query(`update sales set fulfillment_status='returned'
        where business_id=$1 and origin_storefront_id=$2 and storefront_session is not null`, [b,id]);
      await pg!.query(`insert into sale_order_events(business_id,sale_id,event_type,new_status)
        select business_id,id,$3,$3 from sales where business_id=$1 and origin_storefront_id=$2
        and storefront_session=md5('1')::uuid`, [b,id,name==="north" ? "delivered" : "picked_up"]);
      const returned = (await api(owner,"GET",base+"/analytics?days=1")).body.data;
      assert.equal(returned.deliveredConversionRate, 100/visits);
      const query = "?from="+metrics.from+"&to="+metrics.to+"&storefrontId="+id;
      assert.equal((await api(owner,"GET",root+"/orders"+query)).body.total,orders);
      const csv = await api(owner,"GET","/api/export/sales"+query);
      assert.equal(csv.status,200,JSON.stringify(csv.body).slice(0,200));
      assert.match(csv.body,/origin_storefront_id/);
      assert.equal(csv.body.trim().split("\r\n").length,orders+1);
    }
    await pg!.query("insert into sales(business_id,channel,final_total) values ($1,'custom_storefront',90),($1,'woocommerce',50)",[b]);
    assert.equal((await api(owner,"GET",root+"/orders?storefrontId=unattributed")).body.total,1);
    const summary = async (filter:string) => (await api(owner,"GET","/api/reports/online-profitability/summary?channel=custom_storefront"+filter)).body.data.netProductSales;
    const [all,a,d,legacy] = await Promise.all(["","&storefrontId="+ids[0],"&storefrontId="+ids[1],"&storefrontId=unattributed"].map(summary));
    assert.equal(legacy,90);
    assert.equal(all,a+d+legacy);
  });

  it("backfills only consistent same-business evidence and preserves archived history", async () => {
    const owner = await createOwnerCtx("SFP Backfill");
    const b = owner.businessId;
    const outsider = await createOwnerCtx("SFP Other history");
    const client = pg!;
    await client.query("BEGIN");
    try {
      const stores = await client.query(`insert into storefronts (business_id,name,subdomain,theme_id)
        values ($1,'a','sfp-history-a','cornerstone-general'), ($1,'b','sfp-history-b','cornerstone-general'),
        ($2,'other','sfp-history-other','cornerstone-general') returning id`,[b, outsider.businessId]);
      const [a,other,foreign] = stores.rows.map(r=>r.id);
      const shopper = (await client.query("insert into shoppers(business_id,storefront_id,email,password_hash) values($1,$2,'history@example.test','fixture') returning id",[b,a])).rows[0].id;
      const ids = (await client.query(`insert into sales(business_id,channel,shopper_id)
        select $1,'custom_storefront',case when n in (1,2,3) then $2::int end from generate_series(1,6) n returning id`,[b,shopper])).rows.map(r=>r.id);
      for(const [index,id] of [[1,a],[2,other],[3,foreign],[4,other]] as const) {
        await client.query(`insert into online_order_payments(business_id,sale_id,storefront_id,idempotency_key,provider,amount)
          values($1,$2,$3,$4,'mock',100)`,[b,ids[index],id,"backfill-"+ids[index]]);
      }
      await client.query("update storefronts set status='archived' where id=$1",[other]);
      const sql = readFileSync(new URL("../../drizzle/0215_storefront_attribution.sql",import.meta.url),"utf8").split("--> statement-breakpoint")[1]!;
      await client.query(sql);
      assert.equal((await client.query(sql)).rowCount,0);
      const rows = await client.query("select origin_storefront_id from sales where business_id=$1 order by id",[b]);
      assert.deepEqual(rows.rows.map(r=>r.origin_storefront_id),[a,a,null,null,other,null]);
      await assert.rejects(client.query("update sales set origin_storefront_id=$1 where id=$2",[foreign,ids[5]]),{code:"23503"});
    } finally {
      await client.query("ROLLBACK");
    }
  });

  it("stage 6 hardening: analytics scoping, admin suspend/reactivate with audit, cross-tenant walls", async () => {
    const owner = await createOwnerCtx("SFP Analytics Co");
    await api(owner, "PATCH", `/api/businesses/${owner.businessId}/mode`, { mode: "omnichannel" });
    await setBusinessPlan(owner.businessId, {
      features: { hostedStorefront: true, storefrontAnalytics: true },
    });
    const created = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefronts`,
      { name: "Analytics Shop", themeId: "cornerstone-general", subdomain: "sfp-analytics-shop" },
    );
    const sfId = created.body.data.id as number;
    const sfBase = `/api/businesses/${owner.businessId}/storefronts/${sfId}`;

    // Analytics default OFF: beacon accepted silently but nothing recorded.
    const beacon = (body: Record<string, unknown>) =>
      fetch(`${baseUrl}/api/internal/storefront/analytics`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
        body: JSON.stringify({ storefrontId: sfId, ...body }),
      });
    assert.equal((await beacon({ eventType: "visit", path: "/" })).status, 200);
    await prepareStore(owner,sfId);
    assert.equal((await api(owner, "POST", `${sfBase}/publish`)).status, 200);

    // Enable tracking via the portal flag.
    assert.equal(
      (await api(owner, "PATCH", sfBase, { analyticsEnabled: true })).status,
      200,
    );
    await beacon({ eventType: "visit", path: "/", visitorRef: crypto.randomUUID() });
    await beacon({ eventType: "product_view", path: "/products/1", productId: 1 });
    await beacon({ eventType: "product_view", path: "/products/1", productId: 1 });

    // Unknown storefront / garbage events are silently dropped (no probe).
    assert.equal(
      (
        await fetch(`${baseUrl}/api/internal/storefront/analytics`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
          body: JSON.stringify({ storefrontId: 99999999, eventType: "visit" }),
        })
      ).status,
      200,
    );

    const analytics = await api(owner, "GET", `${sfBase}/analytics?days=30`);
    assert.equal(analytics.status, 200);
    assert.equal(analytics.body.data.tracked.visits, 1);
    assert.equal(analytics.body.data.tracked.productViews, 2);
    assert.equal(analytics.body.data.orders, 0);
    assert.equal(analytics.body.data.conversionRate, 0);

    // Cross-tenant: another business cannot read this storefront's analytics.
    const outsider = await createOwnerCtx("SFP Analytics Outsider");
    const crossRead = await api(
      outsider,
      "GET",
      `/api/businesses/${outsider.businessId}/storefronts/${sfId}/analytics`,
    );
    assert.ok([403, 404].includes(crossRead.status));

    // --- SaaS admin suspend/reactivate (audited) ---
    const admin = await createOwnerCtx("SFP Platform Admin");
    await pg!.query("UPDATE users SET platform_role = 'platform_admin' WHERE id = $1", [
      admin.userId,
    ]);

    const denied = await api(outsider, "GET", "/api/saas/storefronts");
    assert.equal(denied.status, 403);

    const list = await api(admin, "GET", "/api/saas/storefronts?search=sfp-analytics-shop");
    assert.equal(list.status, 200);
    assert.ok(list.body.data.some((row: { id: number }) => row.id === sfId));

    const suspend = await api(admin, "POST", `/api/saas/storefronts/${sfId}/suspend`, {
      reason: "stage 6 test",
    });
    assert.equal(suspend.status, 200);

    // Suspended storefront stops resolving immediately.
    const resolved = await internalApi(
      "GET",
      `/api/internal/storefront/resolve?host=sfp-analytics-shop.ezpos.store`,
      internalToken,
    );
    assert.equal(resolved.body.data.resolved, false);

    const reactivate = await api(admin, "POST", `/api/saas/storefronts/${sfId}/reactivate`);
    assert.equal(reactivate.status, 200);
    const restored = await internalApi(
      "GET",
      `/api/internal/storefront/resolve?host=sfp-analytics-shop.ezpos.store`,
      internalToken,
    );
    assert.equal(restored.body.data.resolved, true);

    // Both admin mutations are audited.
    const audits = await pg!.query(
      `SELECT action FROM saas_admin_audit WHERE entity_type = 'storefront' AND entity_id = $1 ORDER BY id DESC LIMIT 2`,
      [sfId],
    );
    const actions = audits.rows.map((row: { action: string }) => row.action);
    assert.ok(actions.includes("storefront.suspend"), "suspend must be audited");
    assert.ok(actions.includes("storefront.reactivate"), "reactivate must be audited");
  });
});
