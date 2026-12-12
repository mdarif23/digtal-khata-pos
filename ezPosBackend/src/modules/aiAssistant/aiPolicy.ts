import { z } from "zod";

const quotaAmount = z.int().nonnegative().max(1_000_000_000_000);

export const usageSchema = z.strictObject({ tokens: quotaAmount, costMicros: quotaAmount });
export type AiUsage = z.infer<typeof usageSchema>;

export const assistantPolicySchema = z.strictObject({
  enabled: z.boolean().default(false),
  inputTokens: z.int().positive().max(32_000),
  outputTokens: z.int().positive().max(8_000),
  timeoutMs: z.int().min(100).max(30_000),
  toolLimit: z.int().min(0).max(5),
  monthlyTokens: quotaAmount,
  monthlyRequests: z.int().nonnegative().max(1_000_000),
  monthlyCostMicros: quotaAmount,
  requestsPerMinute: z.int().positive().max(100),
  concurrentRequests: z.int().positive().max(10),
});

export type AssistantPolicy = z.infer<typeof assistantPolicySchema>;
