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

// Object storage env must be set BEFORE env.ts is evaluated (this suite is
// the only process importing it), so the presign path is exercised. The
// suite registers many owners in one run — lift the auth rate limit too.
process.env.AUTH_RATE_LIMIT_MAX = "10000";
process.env.REFRESH_RATE_LIMIT_MAX = "10000";
process.env.S3_ACCESS_KEY_ID = "it-access-key";
process.env.S3_SECRET_ACCESS_KEY = "it-secret-key";
process.env.S3_ENDPOINT = "http://127.0.0.1:9"; // nothing listens here
process.env.S3_BUCKET = "ezpos-media-test";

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

    // Persistent test DB: clear leftovers from earlier runs so the suite is
    // idempotent (subdomains/domains are globally unique). Businesses from
    // earlier runs stay (RESTRICT FKs) — only platform rows are removed.
    await client.query("DELETE FROM subscriptions WHERE business_id IN (SELECT id FROM businesses WHERE name LIKE 'SFP %')");
    await client.query("DELETE FROM subscription_plans WHERE slug LIKE 'sfp-plan-%'");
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
    token?: string,
  ): Promise<{ status: number; body: any; text: string }> {
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: token ? { "x-internal-token": token } : {},
    }).then(async (res) => {
      const text = await res.text();
      return {
        status: res.status,
        text,
        body: text ? JSON.parse(text) : null,
      };
    });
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

  it("custom domains: feature gate, pending + token, verification failure recorded, primary rules, removal", async () => {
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

    // Verification without real DNS → still pending, error recorded.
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
    const productId = await seedProduct(ownerA.businessId);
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

  it("media: presign issues scoped SigV4 URLs, quota enforced, register requires a real upload", async () => {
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

    // Publish.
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
        deliveryZoneId: zone.body.data.id,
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
          city: "Dhaka",
        },
        lines: [{ variantId: visibleVariant, quantity: 2 }],
        deliveryZoneId: zone.body.data.id,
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
          city: "Dhaka",
        },
        lines: [{ variantId: hiddenVariant, quantity: 99 }],
        deliveryZoneId: zone.body.data.id,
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
    const cart = { storePickup: true, customer, lines: [{ variantId, quantity: 2 }], idempotencyKey: "test-pickup-first" };
    assert.equal((await storefront("", cart)).status, 400);
    assert.equal((await api(owner, "PATCH", storefrontPath, { storePickupEnabled: true })).status, 200);
    assert.equal((await storefront("", { ...cart, paymentMethod: "sslcommerz" })).status, 400);
    const order = await storefront("", cart);
    assert.equal(order.status, 201, JSON.stringify(order.body));
    assert.equal(order.body.data.total, 200);
    assert.equal(order.body.data.status, "pending");
    assert.equal(order.body.data.deliveryFee, 0);
    const saleId = order.body.data.saleId as number;
    const invoiceNumber = order.body.data.invoiceNumber as string;
    const path = `${businessPath}/orders/${saleId}`;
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
        deliveryZoneId: zone.body.data.id,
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

    // Order pending, stock NOT consumed yet.
    const stockBefore = await pg!.query("SELECT quantity FROM inventory_stock WHERE variant_id = $1", [variant]);
    assert.equal(Number(stockBefore.rows[0]!.quantity), 10);

    // Wrong-amount verification is rejected.
    const wrongAmount = await fetch(`${baseUrl}/api/internal/storefront/orders/pay/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({ storefrontId: sfId, saleId: checkoutBody.data.saleId, valId: "MOCK-VALID-999" }),
    });
    assert.equal(wrongAmount.status, 400);

    // Correct verification: server-side core pays + confirms + consumes.
    const verify = await fetch(`${baseUrl}/api/internal/storefront/orders/pay/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": internalToken },
      body: JSON.stringify({ storefrontId: sfId, saleId: checkoutBody.data.saleId, valId: "MOCK-VALID-160" }),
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
      body: JSON.stringify({ storefrontId: sfId, saleId: checkoutBody.data.saleId, valId: "MOCK-VALID-160" }),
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
        deliveryZoneId: zone.body.data.id,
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
    assert.equal((await api(owner, "POST", `${sfBase}/publish`)).status, 200);

    // Enable tracking via the portal flag.
    assert.equal(
      (await api(owner, "PATCH", sfBase, { analyticsEnabled: true })).status,
      200,
    );
    await beacon({ eventType: "visit", path: "/" });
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
