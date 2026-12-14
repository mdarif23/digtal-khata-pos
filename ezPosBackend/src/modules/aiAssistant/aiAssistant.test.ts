import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Request } from "express";
import { z } from "zod";
import { selectAssistantScope, type AssistantContext } from "./aiAccess.js";
import { createAssistantRunner } from "./aiAssistant.service.js";
import { assistantPolicySchema, type AiUsage } from "./aiPolicy.js";
import { mockAssistantProvider } from "./aiProvider.js";
import { createAssistantRegistry, defineAssistantTool } from "./aiTools.js";

const context: AssistantContext = {
  businessId: 12, actorUserId: 4, scope: { kind: "locations", ids: [3] },
  permissions: ["ai.assistant.use", "reports.sales.view"], features: new Set(["aiAssistant"]),
};
const policy = assistantPolicySchema.parse({ enabled: true, inputTokens: 1024, outputTokens: 128,
  timeoutMs: 500, toolLimit: 1, monthlyTokens: 5000, monthlyRequests: 5, monthlyCostMicros: 0,
  requestsPerMinute: 4, concurrentRequests: 2 });
const req = {} as Request;

function fixture() {
  const reservations: number[] = [];
  const settlements: (AiUsage | null)[] = [];
  const audits: unknown[] = [];
  const deps: Parameters<typeof createAssistantRunner>[1] = {
    provider: { ...mockAssistantProvider },
    authorize: async () => context,
    quota: {
      async reserve(value) { reservations.push(value.businessId); },
      async finish(_key, usage) { settlements.push(usage); },
    },
    async audit(_context, _id, name, outcome) { audits.push({ name, outcome }); },
  };
  return { deps, reservations, settlements, audits };
}

const request = () => ({ requestId: randomUUID(), question: "অবস্থা কী?" });

test("scope rejects foreign, empty, and staff business-wide selections", () => {
  assert.throws(() => selectAssistantScope({ kind: "business" }, [3], false), /Business-wide/);
  assert.throws(() => selectAssistantScope({ kind: "assigned" }, [], false), /authorized scope/);
  assert.throws(() => selectAssistantScope({ kind: "locations", ids: [3, 9] }, [3], false), /authorized scope/);
  assert.throws(() => selectAssistantScope({ kind: "current" }, [3], false, 9), /authorized scope/);
  assert.deepEqual(selectAssistantScope({ kind: "assigned" }, [5, 3, 5], false), { kind: "locations", ids: [3, 5] });
});

test("the registry enforces parity, entitlement, permission, and location at execution", async () => {
  const tool = (name: string, metrics: ["merchandiseProfit"] | []) => defineAssistantTool({
    name, description: "Test fixture", scope: "locations", metrics, permissions: ["reports.sales.view"],
    features: ["advancedReports"], classification: "read_only", dataClassification: "restricted",
    input: z.strictObject({}), output: z.boolean(),
    maxBytes: 16, timeoutMs: 100, async run() { return true; },
  });
  const registry = createAssistantRegistry([tool("parity_pending", ["merchandiseProfit"]), tool("authorized", [])]);
  const entitled: AssistantContext = { ...context, features: new Set(["aiAssistant", "advancedReports"]) };
  assert.deepEqual(registry.available(entitled).map((spec) => spec.name), ["authorized"]);
  for (const blocked of [context, { ...entitled, permissions: ["ai.assistant.use"] },
    { ...entitled, scope: { kind: "business" } as const }]) {
    await assert.rejects(registry.execute(blocked, { name: "authorized", input: {} }, new AbortController().signal,
      async () => {}), { code: "AI_TOOL_DENIED" });
  }
  await assert.rejects(registry.execute(entitled, { name: "parity_pending", input: {} }, new AbortController().signal,
    async () => {}), { code: "AI_TOOL_DENIED" });
});

test("the mock probe runs with server-owned scope and accounts usage", async () => {
  const { deps, reservations, settlements, audits } = fixture();
  const input = request();
  const run = createAssistantRunner(policy, deps);
  assert.deepEqual(await run(req, input), { requestId: input.requestId, scope: context.scope, results: [{ status: "ready" }] });
  assert.deepEqual(reservations, [context.businessId]);
  assert.equal(settlements[0]?.costMicros, 0);
  assert.ok(settlements[0]!.tokens > 0);
  assert.deepEqual(audits, [{ name: "foundation_status", outcome: "completed" }]);
});

test("disabled, unauthorized, and forged requests cannot reserve quota", async () => {
  const { deps, reservations } = fixture();
  await assert.rejects(createAssistantRunner({ ...policy, enabled: false }, deps)(req, request()), { code: "AI_ACCESS_DENIED" });
  await assert.rejects(createAssistantRunner(policy, deps)(req, { ...request(), businessId: 99 }), /Invalid assistant request/);
  deps.authorize = async () => { throw Error("denied"); };
  await assert.rejects(createAssistantRunner(policy, deps)(req, request()), /denied/);
  assert.deepEqual(reservations, []);
});

test("provider instructions cannot invoke unknown tools or override scope", async () => {
  const { deps, settlements, audits } = fixture();
  const usage = { tokens: 100, costMicros: 0 };
  deps.provider.plan = async () => ({ calls: [{ name: "execute_sql", input: {} }], usage });
  const run = createAssistantRunner(policy, deps);
  await assert.rejects(run(req, request()), { code: "AI_TOOL_DENIED" });
  deps.provider.plan = async () => ({ calls: [{ name: "foundation_status", input: { businessId: 99 } }], usage });
  await assert.rejects(run(req, request()), /Invalid assistant tool arguments/);
  deps.provider.plan = async () => ({ calls: [], usage, html: "<script>discard</script>" });
  await assert.rejects(run(req, request()), /Invalid assistant provider response/);
  assert.deepEqual(audits, [{ name: null, outcome: "denied" }, { name: "foundation_status", outcome: "failed" }]);
  assert.deepEqual(settlements, [usage, usage, usage]);
});

test("cancellation with unknown usage retains the reservation and hides provider errors", async () => {
  const { deps, settlements } = fixture();
  const cancel = new AbortController();
  deps.provider.plan = async () => {
    cancel.abort(new Error("sensitive provider error"));
    return new Promise(() => {});
  };
  await assert.rejects(createAssistantRunner(policy, deps)(req, request(), cancel.signal), /^Error: Assistant request cancelled\.$/);
  assert.deepEqual(settlements, [null]);
});

test("provider outages and invalid charges fail closed without leaking error text or running tools", async () => {
  const { deps, settlements, audits } = fixture();
  const run = createAssistantRunner(policy, deps);
  deps.provider.plan = async () => { throw Error("private upstream request details"); };
  await assert.rejects(run(req, request()), /^Error: Assistant provider is unavailable\.$/);
  deps.provider.plan = async () => ({ calls: [{ name: "foundation_status", input: {} }], usage: { tokens: 100, costMicros: 1 } });
  await assert.rejects(run(req, request()), /Invalid assistant provider usage/);
  deps.provider.plan = async () => ({ calls: [{ name: "foundation_status", input: {} }, { name: "foundation_status", input: {} }],
    usage: { tokens: 100, costMicros: 0 } });
  await assert.rejects(run(req, request()), /Assistant tool limit exceeded/);
  assert.deepEqual(settlements, [null, null, { tokens: 100, costMicros: 0 }]);
  assert.deepEqual(audits, []);
});
