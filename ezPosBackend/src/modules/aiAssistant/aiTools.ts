import { z } from "zod";
import { hasPermission } from "../../middleware/permissions.js";
import type { PlanFeatureKey } from "../../services/entitlements.js";
import { BadRequestError, ForbiddenError } from "../../utils/handleError.js";
import type { AssistantContext } from "./aiAccess.js";
import { isMetricApproved, type AssistantMetric } from "./aiMetrics.js";

type Definition<Input extends z.ZodType, Output extends z.ZodType> = {
  name: string;
  description: string;
  permissions: readonly string[];
  features: readonly PlanFeatureKey[];
  scope: "any" | "locations" | "business";
  metrics: readonly AssistantMetric[];
  dataClassification: "public" | "business" | "restricted";
  classification: "read_only";
  input: Input;
  output: Output;
  maxBytes: number;
  timeoutMs: number;
  run(context: AssistantContext, input: z.output<Input>, signal: AbortSignal): Promise<z.input<Output>>;
};

export type ToolAudit = (name: string | null, outcome: "denied" | "completed" | "failed") => Promise<void>;

export function defineAssistantTool<Input extends z.ZodType, Output extends z.ZodType>(
  definition: Definition<Input, Output>,
) {
  if (definition.dataClassification !== "public" && definition.permissions.length === 0) {
    throw new Error("Business data tools require a source permission.");
  }
  return {
    spec: { name: definition.name, description: definition.description, inputSchema: z.toJSONSchema(definition.input) },
    metrics: definition.metrics,
    canUse(context: AssistantContext) {
      return hasPermission(context.permissions, "ai.assistant.use") && context.features.has("aiAssistant") &&
        definition.classification === "read_only" && definition.metrics.every(isMetricApproved) &&
        (definition.scope === "any" || definition.scope === context.scope.kind) &&
        definition.permissions.every((permission) => hasPermission(context.permissions, permission)) &&
        definition.features.every((feature) => context.features.has(feature));
    },
    async execute(context: AssistantContext, input: unknown, signal: AbortSignal) {
      const parsed = definition.input.safeParse(input);
      if (!parsed.success) throw new BadRequestError("Invalid assistant tool arguments.");
      const executionSignal = AbortSignal.any([signal, AbortSignal.timeout(definition.timeoutMs)]);
      const raw = await runUntilAborted(executionSignal, () => definition.run(context, parsed.data, executionSignal));
      const result = definition.output.safeParse(raw);
      if (!result.success) throw new Error("Invalid assistant tool output.");
      const value = result.data;
      if (Buffer.byteLength(JSON.stringify(value)) > definition.maxBytes) throw new Error("Assistant tool output exceeds its limit.");
      return value;
    },
  };
}

export async function runUntilAborted<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([aborted, run()]);
  } finally {
    signal.removeEventListener("abort", onAbort!);
  }
}

type Tool = ReturnType<typeof defineAssistantTool>;

export function createAssistantRegistry(tools: readonly Tool[]) {
  const registry = new Map(tools.map((tool) => [tool.spec.name, tool] as const));
  if (registry.size !== tools.length) throw new Error("Duplicate assistant tool definition.");
  return {
    available(context: AssistantContext) {
      return tools.filter((tool) => tool.canUse(context)).map((tool) => tool.spec);
    },
    canReadMetric(context: AssistantContext, metric: string) {
      return tools.some((tool) => tool.metrics.some((id) => id === metric) && tool.canUse(context));
    },
    async execute(context: AssistantContext, call: { name: string; input: unknown }, signal: AbortSignal, audit: ToolAudit) {
      const tool = registry.get(call.name);
      if (!tool?.canUse(context)) {
        await audit(tool?.spec.name ?? null, "denied");
        throw new ForbiddenError("Assistant tool is unavailable.", "AI_TOOL_DENIED");
      }
      try {
        const result = await tool.execute(context, call.input, signal);
        await audit(tool.spec.name, "completed");
        return result;
      } catch (error) {
        await audit(tool.spec.name, "failed");
        throw error;
      }
    },
  };
}
