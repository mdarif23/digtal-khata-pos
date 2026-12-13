import { mkdtemp, readFile, readdir, unlink, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
/**
 * Phase 3 integration tests: email verification, password reset, and the
 * onboarding business profile — against a REAL PostgreSQL database.
 * Double-guarded like the other suites: runs ONLY with INTEGRATION_TESTS=1
 * AND DATABASE_URL pointing at ezpos_test (fail-closed).
 *
 * Plain `npm test` NEVER runs this file.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { buildApp } from "../app.js";
import { ensureRbacSeed } from "../rbac/seed.js";
import { env } from "../config/env.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("onboarding and account recovery integration", { skip: !runIntegration }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";
  let pg: import("pg").Client | null = null;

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
    await ensureRbacSeed();

    const app = buildApp();
    server = app.listen(0);
    const address = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    server?.close();
    await pg?.end();
    pg = null;
  });

  let counter = 0;
  const uniqueEmail = () =>
    `onb-${Date.now()}-${(counter += 1)}@example.test`;

  it("opens a local test inbox link exactly once without reporting external delivery", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ezpos-inbox-"));
    const previous = process.env.EMAIL_PREVIEW_DIR;
    const provider = env.emailProvider;
    try {
      process.env.EMAIL_PREVIEW_DIR = dir;
      Object.assign(env, { emailProvider: "console" });
      const email = uniqueEmail();
      await register(email);
      const names = await readdir(dir);
      assert.equal(names.length, 1);
      const preview = JSON.parse(await readFile(join(dir, names[0]!), "utf8"));
      assert.equal(preview.to, email);
      const url = preview.html.match(/href="([^"]+\/verify-email\?token=[^"]+)"/)?.[1];
      assert.ok(url);
      const verify = () => fetch(baseUrl + "/api/auth/verify-email" + new URL(url).search);
      assert.equal((await verify()).status, 200);
      assert.equal((await verify()).status, 400);
    } finally {
      if (previous === undefined) delete process.env.EMAIL_PREVIEW_DIR;
      else process.env.EMAIL_PREVIEW_DIR = previous;
      Object.assign(env, { emailProvider: provider });
      for (const name of await readdir(dir)) await unlink(join(dir, name));
      await rmdir(dir);
    }
  });

  async function register(email: string): Promise<{ token: string }> {
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "Onboard Test",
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
    assert.equal(login.status, 200);
    const body = (await login.json()) as { accessToken: string };
    return { token: body.accessToken };
  }

  it("stores a verification token at registration and rejects invalid links", async () => {
    const email = uniqueEmail();
    await register(email);

    const tokenRow = await pg!.query(
      `SELECT t.token_hash FROM email_verification_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE u.email = $1 AND t.used_at IS NULL
       ORDER BY t.id DESC LIMIT 1`,
      [email],
    );
    assert.equal(tokenRow.rows.length, 1);

    const bad = await fetch(
      `${baseUrl}/api/auth/verify-email?token=not-a-real-token-value`,
    );
    assert.equal(bad.status, 400);
  });

  it("reports provider failures, verifies a resent link once and stops sending after verification", async (t) => {
    const email = uniqueEmail();
    const original = {
      emailProvider: env.emailProvider,
      resendApiKey: env.resendApiKey,
      emailFrom: env.emailFrom,
    };
    t.after(() => { Object.assign(env, original); });
    const localFetch = globalThis.fetch;
    let deliveries = 0;
    let verificationLink = "";
    let rejectDelivery = false;
    // Only the provider is simulated. The requests to Express and PostgreSQL
    // exercise registration, throttling, token persistence and verification.
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url.startsWith(baseUrl + "/")) return localFetch(url, init);
      assert.equal(url, "https://api.resend.com/emails");
      const message = JSON.parse(String(init?.body)) as { html: string; to: string[] };
      assert.deepEqual(message.to, [email]);
      deliveries++;
      if (rejectDelivery) return new Response("Unavailable", { status: 503 });
      verificationLink = message.html.match(/href="([^"]+\/verify-email\?token=[^"]+)"/)?.[1] ?? "";
      return Response.json({ id: "fixture-" + deliveries });
    });
    Object.assign(env, {
      emailProvider: "resend",
      resendApiKey: "local-fixture",
      emailFrom: "test@example.invalid",
    });
    const { token } = await register(email);
    assert.equal(deliveries, 1);
    const resend = () => fetch(baseUrl + "/api/auth/resend-verification", {
      method: "POST",
      headers: { Authorization: "Bearer " + token },
    });
    const advanceWindow = () => pg!.query(
      "UPDATE email_verification_tokens SET created_at = now() - interval '2 minutes' WHERE user_id = (SELECT id FROM users WHERE email = $1)",
      [email],
    );
    await advanceWindow();
    rejectDelivery = true;
    const outage = await resend();
    assert.equal(outage.status, 503);
    assert.equal((await outage.json() as { success: boolean }).success, false);
    assert.equal((await resend()).status, 429);
    assert.equal(deliveries, 2);

    await advanceWindow();
    rejectDelivery = false;
    verificationLink = "";
    const accepted = await resend();
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json() as { delivery: string }).delivery, "accepted");
    assert.ok(verificationLink);
    const query = new URL(verificationLink).search;
    const verify = () => fetch(baseUrl + "/api/auth/verify-email" + query);
    assert.equal((await verify()).status, 200);
    assert.equal((await verify()).status, 400);
    const verified = await resend();
    assert.equal(verified.status, 200);
    assert.equal((await verified.json() as { delivery: string }).delivery, "verified");
    assert.equal(deliveries, 3);
  });

  it("resend-verification issues a fresh token and throttles rapid retries", async () => {
    const email = uniqueEmail();
    const { token } = await register(email);

    // Registration counts toward the throttle even with delivery disabled.
    const throttled = await fetch(`${baseUrl}/api/auth/resend-verification`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(throttled.status, 429);

    // Backdate the last token past the throttle window; resend now succeeds.
    await pg!.query(
      `UPDATE email_verification_tokens SET created_at = now() - interval '2 minutes'
       WHERE id IN (
         SELECT t.id FROM email_verification_tokens t
         JOIN users u ON u.id = t.user_id
         WHERE u.email = $1 ORDER BY t.id DESC LIMIT 1
       )`,
      [email],
    );
    const first = await fetch(`${baseUrl}/api/auth/resend-verification`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(first.status, 200);
    if (env.emailProvider === "none" || env.emailProvider === "console") {
      const response = await first.json() as { delivery: string; message: string };
      assert.equal(response.delivery, "unavailable");
      assert.doesNotMatch(response.message, /sent|check your inbox/i);
    }

    const second = await fetch(`${baseUrl}/api/auth/resend-verification`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(second.status, 429);

    const tokens = await pg!.query(
      `SELECT t.id FROM email_verification_tokens t
       JOIN users u ON u.id = t.user_id WHERE u.email = $1`,
      [email],
    );
    // Register (1) + successful resend (1) = 2 — throttled calls stored nothing.
    assert.equal(tokens.rows.length, 2);
  });

  it("forgot-password + reset-password changes the password and revokes sessions", async () => {
    const email = uniqueEmail();
    await register(email);

    const forgot = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    assert.equal(forgot.status, 200);

    const tokenRow = await pg!.query(
      `SELECT t.id FROM password_reset_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE u.email = $1 AND t.used_at IS NULL
       ORDER BY t.id DESC LIMIT 1`,
      [email],
    );
    assert.equal(tokenRow.rows.length, 1);
    const tokenId = tokenRow.rows[0]!.id as number;

    // The raw token is only in the (console) email, so verify the flow via a
    // forged token failing, then exercise the real path through the service
    // side effects: forge a token row with a known hash.
    await pg!.query("DELETE FROM password_reset_tokens WHERE id = $1", [tokenId]);
    const crypto = await import("node:crypto");
    const rawToken = `test-reset-${crypto.randomBytes(24).toString("hex")}`;
    const tokenHash = crypto
      .createHash("sha256")
      .update(rawToken)
      .digest("hex");
    await pg!.query(
      `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
       SELECT id, $2, now() + interval '1 hour' FROM users WHERE email = $1`,
      [email, tokenHash],
    );

    const reset = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: rawToken, password: "brand-new-pass-456" }),
    });
    assert.equal(reset.status, 200);

    // Old password rejected. Any session held before the reset is revoked.
    const oldLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    assert.equal(oldLogin.status, 401);
    const sessions = await pg!.query(
      `SELECT count(*)::int AS open FROM refresh_tokens r
       JOIN users u ON u.id = r.user_id
       WHERE u.email = $1 AND r.revoked_at IS NULL`,
      [email],
    );
    assert.equal(sessions.rows[0]!.open, 0);

    // New password works (this also creates a fresh session).
    const newLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "brand-new-pass-456" }),
    });
    assert.equal(newLogin.status, 200);

    // Token is single-use.
    const reuse = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: rawToken,
        password: "another-pass-789",
      }),
    });
    assert.equal(reuse.status, 400);
  });

  it("forgot-password never reveals whether the email exists", async () => {
    const unknown = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: `nobody-${Date.now()}@example.test` }),
    });
    assert.equal(unknown.status, 200);
    const body = (await unknown.json()) as { message?: string };
    assert.match(body.message ?? "", /if an account exists/i);

    const tokens = await pg!.query(
      `SELECT t.id FROM password_reset_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE u.email = $1`,
      [`nobody-${Date.now()}@example.test`],
    );
    assert.equal(tokens.rows.length, 0);
  });

  it("onboarding updates the business profile (type, country, currency, timezone)", async () => {
    const email = uniqueEmail();
    const { token } = await register(email);
    const biz = await fetch(`${baseUrl}/api/businesses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ name: "Onboard General Store" }),
    });
    assert.equal(biz.status, 201);
    const { business } = (await biz.json()) as { business: { id: number } };

    const update = await fetch(`${baseUrl}/api/businesses/${business.id}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Business-Id": String(business.id),
      },
      body: JSON.stringify({
        businessType: "Grocery / mini market",
        country: "Bangladesh",
        currency: "bdt", // normalized to BDT
        timezone: "Asia/Dhaka",
        address: "12 Shop Lane, Dhaka",
      }),
    });
    assert.equal(update.status, 200);

    const detail = await fetch(`${baseUrl}/api/businesses/${business.id}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Business-Id": String(business.id),
      },
    });
    assert.equal(detail.status, 200);
    const detailBody = (await detail.json()) as {
      business: {
        businessType?: string;
        country?: string;
        currency?: string;
        timezone?: string;
      };
    };
    assert.equal(detailBody.business.businessType, "Grocery / mini market");
    assert.equal(detailBody.business.country, "Bangladesh");
    assert.equal(detailBody.business.currency, "BDT");
    assert.equal(detailBody.business.timezone, "Asia/Dhaka");

    // Validation: bad currency and bad timezone are rejected.
    const badCurrency = await fetch(`${baseUrl}/api/businesses/${business.id}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Business-Id": String(business.id),
      },
      body: JSON.stringify({ currency: "TAKA" }),
    });
    assert.equal(badCurrency.status, 400);

    const badTimezone = await fetch(`${baseUrl}/api/businesses/${business.id}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Business-Id": String(business.id),
      },
      body: JSON.stringify({ timezone: "Dhaka time" }),
    });
    assert.equal(badTimezone.status, 400);
  });

  it("a suspended subscription blocks writes (read-only enforcement)", async () => {
    const email = uniqueEmail();
    const { token } = await register(email);
    const biz = await fetch(`${baseUrl}/api/businesses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ name: "Suspended Co" }),
    });
    assert.equal(biz.status, 201);
    const { business } = (await biz.json()) as { business: { id: number } };

    await pg!.query(
      "UPDATE subscriptions SET status = 'suspended' WHERE business_id = $1",
      [business.id],
    );

    const res = await fetch(`${baseUrl}/api/businesses/${business.id}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Business-Id": String(business.id),
      },
      body: JSON.stringify({ name: "Should Not Apply" }),
    });
    assert.equal(res.status, 403);
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, "SUBSCRIPTION_REQUIRED");
  });
});
