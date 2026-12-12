import type { AiUsage } from "./aiPolicy.js";
import { planQuestion } from "./aiQuestion.js";

export interface ProviderTool {
  name: string;
  description: string;
  inputSchema: object;
}

export type ProviderLimits = { inputTokens: number; outputTokens: number };

export interface AssistantProvider {
  id: string;
  model: string;
  /** Total worst-case charge for one bounded planning request. */
  quote(limits: ProviderLimits): AiUsage;
  plan(request: { question: string; tools: readonly ProviderTool[]; limits: ProviderLimits;
    signal: AbortSignal }): Promise<unknown>;
}

export const mockAssistantProvider: AssistantProvider = {
  id: "mock",
  model: "deterministic-v1",
  quote({ inputTokens, outputTokens }) {
    return { tokens: inputTokens + outputTokens, costMicros: 0 };
  },
  async plan({ question, tools, limits, signal }) {
    signal.throwIfAborted();
    const planned = tools.some((tool) => tool.name === "foundation_status") ? { name: "foundation_status", input: {} }
      : planQuestion(question);
    const calls = planned && tools.some((tool) => tool.name === planned.name) ? [{ name: planned.name, input: planned.input }] : [];
    if (planned && "related" in planned && calls.length && tools.some((tool) => tool.name === planned.related)) {
      calls.push({ name: planned.related as string, input: planned.input });
    }
    const reason = calls.length ? undefined : planned ? "unavailable" : "unsupported";
    const inputBytes = Buffer.byteLength(JSON.stringify({ question, tools }));
    const outputBytes = Buffer.byteLength(JSON.stringify(calls));
    if (inputBytes > limits.inputTokens || outputBytes > limits.outputTokens) throw new Error("Mock request exceeds its budget.");
    return { calls, ...(reason ? { reason } : {}), usage: { tokens: inputBytes + outputBytes, costMicros: 0 } };
  },
};
