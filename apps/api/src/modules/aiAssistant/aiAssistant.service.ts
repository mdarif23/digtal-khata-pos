import type { Request } from "express";
import { z } from "zod";
import { recordAudit } from "../../services/audit.js";
import { BadRequestError, ForbiddenError } from "../../utils/handleError.js";
import { assistantScopeSchema, loadAssistantContext, type AssistantContext } from "./aiAccess.js";
import { assistantPolicySchema, usageSchema, type AiUsage } from "./aiPolicy.js";
import { mockAssistantProvider, type AssistantProvider } from "./aiProvider.js";
import { postgresAiQuota, type AiQuota } from "./aiQuota.js";
import { createAssistantRegistry, defineAssistantTool, runUntilAborted, type ToolAudit } from "./aiTools.js";

const requestSchema = z.strictObject({
  requestId: z.uuid(),
  question: z.string().trim().min(1).max(2_000),
  scope: assistantScopeSchema.default({ kind: "current" }),
});

const providerResultSchema = z.strictObject({
  calls: z.array(z.strictObject({ name: z.string().min(1).max(64), input: z.json() })).max(5),
  usage: usageSchema,
  reason: z.enum(["unsupported", "unavailable"]).optional(),
});

const registry = createAssistantRegistry([defineAssistantTool({
  name: "foundation_status",
  description: "Return the status of the mock assistant foundation.",
  permissions: ["ai.assistant.use"], features: ["aiAssistant"], scope: "any", metrics: [],
  classification: "read_only", dataClassification: "public",
  input: z.strictObject({}), output: z.strictObject({ status: z.literal("ready") }),
  maxBytes: 64, timeoutMs: 1000,
  async run() { return { status: "ready" as const }; },
})]);

type Dependencies = {
  provider: AssistantProvider;
  quota: AiQuota;
  authorize(req: Request, scope: z.output<typeof assistantScopeSchema>): Promise<AssistantContext>;
  audit(context: AssistantContext, requestId: string, ...event: Parameters<ToolAudit>): Promise<void>;
};

/** Runs one bounded, authorized turn against the configured provider. */
export function createAssistantRunner(configuration: unknown, dependencies: Dependencies, toolsRegistry = registry) {
  const policy = assistantPolicySchema.parse(configuration);
  return async (req: Request, value: unknown, cancel?: AbortSignal) => {
    if (!policy.enabled) throw new ForbiddenError("Assistant access is unavailable.", "AI_ACCESS_DENIED");
    const parsed = requestSchema.safeParse(value);
    if (!parsed.success) throw new BadRequestError("Invalid assistant request.");
    const { requestId, question, scope } = parsed.data;
    const context = await dependencies.authorize(req, scope);
    const key = { businessId: context.businessId, requestId };
    const { provider, quota } = dependencies;
    const limits = { inputTokens: policy.inputTokens, outputTokens: policy.outputTokens };
    const tools = policy.toolLimit > 0 ? toolsRegistry.available(context) : [];
    if (Buffer.byteLength(JSON.stringify({ question, tools })) > limits.inputTokens) {
      throw new BadRequestError("Assistant request exceeds the input budget.");
    }
    const maximum = usageSchema.parse(provider.quote(limits));
    if (maximum.tokens < limits.inputTokens + limits.outputTokens) throw new Error("Invalid assistant quota estimate.");
    cancel?.throwIfAborted();
    await quota.reserve({ ...key, actorUserId: context.actorUserId, provider: provider.id, model: provider.model, maximum }, policy);

    const deadline = AbortSignal.timeout(policy.timeoutMs);
    const signal = cancel ? AbortSignal.any([cancel, deadline]) : deadline;
    let usage: AiUsage | null = null;
    try {
      let raw: unknown;
      try {
        raw = await runUntilAborted(signal, () => provider.plan({ question, tools, limits, signal }));
      } catch {
        if (cancel?.aborted) throw new Error("Assistant request cancelled.");
        if (deadline.aborted) throw new Error("Assistant request timed out.");
        throw new Error("Assistant provider is unavailable.");
      }
      const reportedUsage = usageSchema.safeParse(raw && typeof raw === "object" && "usage" in raw ? raw.usage : null);
      if (!reportedUsage.success || reportedUsage.data.tokens > maximum.tokens ||
          reportedUsage.data.costMicros > maximum.costMicros) throw new Error("Invalid assistant provider usage.");
      usage = reportedUsage.data;
      const parsedPlan = providerResultSchema.safeParse(raw);
      if (!parsedPlan.success) throw new Error("Invalid assistant provider response.");
      const plan = parsedPlan.data;
      if (plan.calls.length > policy.toolLimit) throw new Error("Assistant tool limit exceeded.");

      const results: unknown[] = [];
      for (const call of plan.calls) {
        results.push(await toolsRegistry.execute(context, call, signal, (...event) => dependencies.audit(context, requestId, ...event)));
      }
      return { requestId, scope: context.scope, results, ...(plan.reason && results.length === 0 ? { reason: plan.reason } : {}) };
    } finally {
      await quota.finish(key, usage);
    }
  };
}

export function createMockAssistant(configuration: unknown, toolsRegistry = registry) {
  return createAssistantRunner(configuration, {
    provider: mockAssistantProvider,
    quota: postgresAiQuota,
    authorize: loadAssistantContext,
    audit: (context, requestId, tool, outcome) => recordAudit({
      businessId: context.businessId, actorUserId: context.actorUserId,
      action: "ai.tool_attempt", entityType: "ai_request", requestId, metadata: { tool, outcome },
    }),
  }, toolsRegistry);
}
