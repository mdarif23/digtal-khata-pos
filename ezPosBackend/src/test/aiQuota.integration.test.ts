import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Request } from "express";
import { createMockAssistant } from "../modules/aiAssistant/aiAssistant.service.js";
import { assistantPolicySchema } from "../modules/aiAssistant/aiPolicy.js";
import { postgresAiQuota } from "../modules/aiAssistant/aiQuota.js";
import { connectTestDb } from "./helpers/db.js";

test("PostgreSQL assistant quota serializes requests and accounts for uncertain usage", {
  skip: process.env.INTEGRATION_TESTS !== "1" || !process.env.DATABASE_URL,
}, async () => {
  const client = await connectTestDb();
  const businessIds: number[] = [];
  let actorUserId: number | undefined;
  let planId: number | undefined;
  let auditedBusinessId: number | undefined;
  try {
    const stamp = randomUUID();
    const user = await client.query<{ id: number }>(
      "INSERT INTO users (full_name, email, password_hash) VALUES ('AI quota test', $1, '!') RETURNING id",
      [`${stamp}@example.test`]);
    actorUserId = user.rows[0]!.id;
    const businesses = await client.query<{ id: number }>(
      "INSERT INTO businesses (name, slug, created_by_user_id) VALUES ('AI quota A', $1, $3), ('AI quota B', $2, $3) RETURNING id",
      [`ai-a-${stamp}`, `ai-b-${stamp}`, actorUserId]);
    businessIds.push(...businesses.rows.map((row) => row.id));
    const [first, second] = businesses.rows;
    const policy = assistantPolicySchema.parse({ enabled: true, inputTokens: 1024, outputTokens: 128, timeoutMs: 30_000,
      toolLimit: 1, monthlyTokens: 2000, monthlyRequests: 4, monthlyCostMicros: 100,
      requestsPerMinute: 10, concurrentRequests: 1 });
    const reserve = (businessId: number, requestId: string, limits = policy) => postgresAiQuota.reserve({
      businessId, requestId, actorUserId: actorUserId!, provider: "mock", model: "quota-test",
      maximum: { tokens: 1000, costMicros: 60 },
    }, limits);

    const ids = Array.from({ length: 6 }, () => randomUUID());
    const outcomes = await Promise.allSettled(ids.map((id) => reserve(first!.id, id)));
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") assert.equal(outcome.reason.code, "AI_MONTHLY_LIMIT");
    }
    assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
    const requestId = ids[outcomes.findIndex((outcome) => outcome.status === "fulfilled")]!;
    const key = { businessId: first!.id, requestId };
    await assert.rejects(reserve(first!.id, requestId), { code: "AI_REQUEST_EXISTS" });
    await reserve(second!.id, requestId);
    await assert.rejects(reserve(first!.id, randomUUID(), { ...policy, monthlyCostMicros: 1000 }), { code: "AI_CONCURRENCY_LIMIT" });
    await postgresAiQuota.finish(key, { tokens: 10, costMicros: 1 });
    await postgresAiQuota.finish(key, { tokens: 0, costMicros: 0 });
    await assert.rejects(reserve(first!.id, randomUUID(), { ...policy, requestsPerMinute: 1 }), { code: "AI_RATE_LIMIT" });
    const uncertain = randomUUID();
    await reserve(first!.id, uncertain);
    await postgresAiQuota.finish({ businessId: first!.id, requestId: uncertain }, null);
    await assert.rejects(reserve(first!.id, randomUUID()), { code: "AI_MONTHLY_LIMIT" });

    const rows = await client.query(
      "SELECT status, tokens, cost_micros FROM ai_usage_requests WHERE business_id = $1 ORDER BY created_at",
      [first!.id]);
    assert.deepEqual(rows.rows, [
      { status: "settled", tokens: "10", cost_micros: "1" },
      { status: "indeterminate", tokens: "1000", cost_micros: "60" },
    ]);

    const mock = createMockAssistant({ ...policy, monthlyTokens: 5000, monthlyCostMicros: 1000 });
    const req = { user: { id: actorUserId }, membership: { businessId: second!.id, permissions: ["*"] },
      subscriptionAccess: { accessMode: "full" } } as Request;
    const probe = { requestId: randomUUID(), question: "Foundation status", scope: { kind: "business" } };
    await assert.rejects(mock(req, probe), { code: "AI_ACCESS_DENIED" });
    const plan = await client.query<{ id: number }>(`
      INSERT INTO subscription_plans (name, slug, interval, price, features)
      VALUES ('AI test fixture', $1, 'monthly', 0, '{"aiAssistant":true}'::jsonb) RETURNING id`, [`ai-${stamp}`]);
    planId = plan.rows[0]!.id;
    await client.query(`INSERT INTO subscriptions (business_id, plan_id, status, starts_at, current_period_start, current_period_end)
      VALUES ($1, $2, 'active', now(), now(), now() + interval '1 month')`, [second!.id, planId]);
    await postgresAiQuota.finish({ businessId: second!.id, requestId }, { tokens: 10, costMicros: 0 });
    auditedBusinessId = second!.id;
    assert.deepEqual(await mock(req, probe), { requestId: probe.requestId, scope: { kind: "business" }, results: [{ status: "ready" }] });
    await assert.rejects(mock(req, probe), { code: "AI_REQUEST_EXISTS" });
    const audit = await client.query("SELECT metadata FROM audit_log WHERE business_id = $1 AND request_id = $2",
      [auditedBusinessId, probe.requestId]);
    assert.deepEqual(audit.rows, [{ metadata: { tool: "foundation_status", outcome: "completed" } }]);
  } finally {
    try {
      await client.query("DELETE FROM subscriptions WHERE business_id = ANY($1::int[])", [businessIds]);
      if (planId !== undefined) await client.query("DELETE FROM subscription_plans WHERE id = $1", [planId]);
      // The audited fixture stays linked to its append-only audit event.
      await client.query("DELETE FROM businesses WHERE id = ANY($1::int[])",
        [businessIds.filter((id) => id !== auditedBusinessId)]);
      if (actorUserId !== undefined && auditedBusinessId === undefined) {
        await client.query("DELETE FROM users WHERE id = $1", [actorUserId]);
      }
    } finally {
      await client.end();
    }
  }
});
