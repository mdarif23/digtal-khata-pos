/**
 * HTTP-level integration tests for the auth and business flows.
 *
 * These tests exercise the real Express app against a REAL PostgreSQL
 * database and INSERT users, businesses, and tokens. They are double-guarded:
 * they only run when BOTH conditions hold —
 *   1. INTEGRATION_TESTS=1 is set explicitly, and
 *   2. DATABASE_URL points at a disposable test database
 *      (dotenv must not win: pass DATABASE_URL on the command line so it
 *      overrides the .env value).
 *
 * Run with:
 *   DATABASE_URL=postgresql://.../ezpos_test INTEGRATION_TESTS=1 npm test
 *
 * Plain `npm test` NEVER runs this file, so the development database can
 * never be touched by accident.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { ensureRbacSeed } from "../rbac/seed.js";
import { env } from "../config/env.js";
import { buildApp } from "../app.js";
import { db } from "../db/schema/index.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("auth + business integration", { skip: !runIntegration }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";
  let trialConfigured = false;

  before(async () => {
    // Fail closed: refuse to write to anything but ezpos_test.
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const db = (await client.query("SELECT current_database() AS db")).rows[0].db;
    if (db !== "ezpos_test") {
      await client.end();
      throw new Error(
        `SAFETY ABORT: connected to "${db}" — integration tests may only run against ezpos_test.`,
      );
    }

    try {
      const plans = await client.query(
        "SELECT id FROM subscription_plans WHERE slug = $1 AND is_active = true",
        [env.trialPlanSlug],
      );
      trialConfigured = plans.rows.length > 0;
    } finally {
      await client.end();
    }
    // buildApp omits the startup permission catalog initialization in server.ts.
    await ensureRbacSeed();
    const app = buildApp();
    server = app.listen(0);
    const address = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(() => {
    server?.close();
  });

  const uniqueEmail = () =>
    `test-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`;

  let accessToken = "";
  let refreshTokenCookie = "";
  const testEmail = uniqueEmail();

  it("registers a user and never returns the password hash", async () => {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "Integration Test",
        email: testEmail,
        password: "strong-password-123",
      }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { user: Record<string, unknown> };
    assert.equal(body.user.email, testEmail);
    assert.ok(!JSON.stringify(body).includes("passwordHash"));
    assert.ok(!JSON.stringify(body).includes("password_hash"));
  });

  it("rejects duplicate registration with 409", async () => {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "Integration Test",
        email: testEmail,
        password: "strong-password-123",
      }),
    });
    assert.equal(res.status, 409);
  });

  it("rejects invalid registration data with 400", async () => {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fullName: "A", email: "bad", password: "x" }),
    });
    assert.equal(res.status, 400);
  });

  it("logs in with valid credentials and sets the refresh cookie", async () => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: testEmail, password: "strong-password-123" }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { accessToken: string };
    accessToken = body.accessToken;
    assert.ok(accessToken.length > 20);
    const setCookie = res.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /ezpos_refresh_token=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /Path=\/api\/auth/i);
    assert.match(setCookie, /SameSite=Lax/i);
    refreshTokenCookie = setCookie.split(";")[0] ?? "";
  });

  it("fails login with generic error for wrong password", async () => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: testEmail, password: "wrong-password" }),
    });
    assert.equal(res.status, 401);
    const body = (await res.json()) as { message: string };
    assert.equal(body.message, "Invalid email or password.");
  });

  it("keeps preflight available and returns 503 instead of a false logout on a failed lookup", async (t) => {
    const query = t.mock.method(db, "select", () => {
      throw Object.assign(new Error("simulated checkout timeout"), { code: "EZPOS_DB_ACQUIRE_TIMEOUT" });
    });
    const preflight = await fetch(`${baseUrl}/api/auth/me`, {
      method: "OPTIONS",
      headers: { Origin: env.corsOrigins[0]!, "Access-Control-Request-Method": "GET" },
    });
    assert.equal(preflight.status, 204);
    assert.equal(query.mock.callCount(), 0);
    const me = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    assert.equal(me.status, 503);
    assert.equal(query.mock.callCount(), 1);
    assert.equal((await me.json() as { code: string }).code, "DATABASE_UNAVAILABLE");
    const refresh = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST", headers: { Cookie: refreshTokenCookie },
    });
    assert.equal(refresh.status, 503);
    assert.equal(refresh.headers.get("set-cookie"), null);
  });

  it("rolls back the old refresh credential if saving its replacement fails", async (t) => {
    const transaction = db.transaction.bind(db);
    let interrupted = false;
    t.mock.method(db, "transaction", (callback: Parameters<typeof db.transaction>[0]) =>
      transaction(async tx => {
        t.mock.method(tx, "insert", () => {
          interrupted = true;
          throw Object.assign(new Error("simulated statement timeout"), { code: "57014" });
        });
        return callback(tx);
      }));
    const refresh = () => fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST", headers: { Cookie: refreshTokenCookie },
    });
    const failure = await refresh();
    assert.equal(interrupted, true);
    assert.equal(failure.status, 503);
    assert.equal(failure.headers.get("set-cookie"), null);
    t.mock.restoreAll();
    const retry = await refresh();
    assert.equal(retry.status, 200);
    refreshTokenCookie = (retry.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  });

  it("rotates the refresh token and invalidates the previous one", async () => {
    const first = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { Cookie: refreshTokenCookie },
    });
    assert.equal(first.status, 200);
    const newCookie = (first.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    assert.notEqual(newCookie, refreshTokenCookie);

    // Reusing the OLD token must be rejected...
    const reuse = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { Cookie: refreshTokenCookie },
    });
    assert.equal(reuse.status, 401);
    assert.equal(reuse.headers.get("set-cookie"), null, "a losing tab must not delete the winner's cookie");

    // ...while the NEW token keeps working.
    const second = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { Cookie: newCookie },
    });
    assert.equal(second.status, 200);
    refreshTokenCookie = (second.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  });

  it("returns the current user with memberships from /me", async () => {
    const res = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { user: { email: string } };
    assert.equal(body.user.email, testEmail);
  });

  it("creates an owner membership and grants only a configured trial", async () => {
    const res = await fetch(`${baseUrl}/api/businesses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ name: `Test Biz ${Date.now()}` }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as {
      business: { id: number; slug: string };
      ownerRoleSlug: string;
      trialSkipped: boolean;
      subscription: { status: string; trial: boolean; currentPeriodEnd: string | null };
    };
    assert.equal(body.ownerRoleSlug, "owner");
    assert.equal(body.subscription.status, trialConfigured ? "trialing" : "none");
    assert.equal(body.subscription.trial, trialConfigured);
    assert.equal(body.trialSkipped, !trialConfigured);
    if (trialConfigured) {
      const end = Date.parse(body.subscription.currentPeriodEnd ?? "");
      assert.ok(Math.abs(end - Date.now() - env.trialDays * 86400000) < 60_000);
    }
  });

  it("does not grant another trial for a second business owned by the same user", async () => {
    const res = await fetch(`${baseUrl}/api/businesses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ name: `Second shop ${Date.now()}` }),
    });
    assert.equal(res.status, 201);
    const body = await res.json() as { trialSkipped: boolean; subscription: {status:string;trial:boolean} };
    assert.equal(body.subscription.status, "none");
    assert.equal(body.subscription.trial, false);
    assert.equal(body.trialSkipped, true);
  });

  it("rejects business access for a business the user does not belong to", async () => {
    // The user has two memberships (id 1 is likely another business;
    // use an implausibly large id to avoid touching real rows).
    const res = await fetch(`${baseUrl}/api/businesses/999999999`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    assert.equal(res.status, 403);
  });

  it("rejects unauthenticated access to /me", async () => {
    const res = await fetch(`${baseUrl}/api/auth/me`);
    assert.equal(res.status, 401);
  });

  it("logs out and revokes the refresh token", async () => {
    const logout = await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: { Cookie: refreshTokenCookie },
    });
    assert.equal(logout.status, 200);

    const afterLogout = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { Cookie: refreshTokenCookie },
    });
    assert.equal(afterLogout.status, 401);
  });
});
