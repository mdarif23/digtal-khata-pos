import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { aiUsageRequests as requests } from "../../db/schema/aiUsageRequests.js";
import { ConflictError, ForbiddenError } from "../../utils/handleError.js";
import type { AssistantPolicy, AiUsage } from "./aiPolicy.js";

export type UsageKey = { businessId: number; requestId: string };
type Reservation = UsageKey & { actorUserId: number; provider: string; model: string; maximum: AiUsage };

export interface AiQuota {
  reserve(request: Reservation, policy: AssistantPolicy): Promise<void>;
  finish(key: UsageKey, usage: AiUsage | null): Promise<void>;
}

export async function getAssistantUsage(businessId: number, policy: AssistantPolicy) {
  const { rows: [usage] } = await db.execute<{ usedRequests: number; usedTokens: string; resetsAt: string }>(sql`
    WITH billing_period AS (SELECT date_trunc('month', statement_timestamp() AT TIME ZONE 'UTC') AS start)
    SELECT count(r.request_id)::int AS "usedRequests", coalesce(sum(r.tokens), 0)::text AS "usedTokens",
      ((w.start + interval '1 month') AT TIME ZONE 'UTC')::text AS "resetsAt"
    FROM billing_period w LEFT JOIN ai_usage_requests r ON r.business_id = ${businessId}
      AND r.created_at >= (w.start AT TIME ZONE 'UTC')
    GROUP BY w.start
  `);
  if (!usage) throw new Error("Assistant usage is unavailable.");
  return {
    requests: { used: usage.usedRequests, limit: policy.monthlyRequests },
    tokens: { used: Number(usage.usedTokens), limit: policy.monthlyTokens },
    resetsAt: new Date(usage.resetsAt).toISOString(),
  };
}

function quotaExceeded(code: string): never {
  throw new ForbiddenError("Assistant usage limit reached.", code);
}

export const postgresAiQuota: AiQuota = {
  async reserve(request, policy) {
    const { businessId, requestId, actorUserId, provider, model, maximum } = request;
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '3s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
      // The business lock serializes admission across all API processes. Read
      // the clock after acquiring it so queued requests use the correct window.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ai-usage:${businessId}`}, 0))`);
      const [duplicate] = await tx.select({ requestId: requests.requestId }).from(requests)
        .where(and(eq(requests.businessId, businessId), eq(requests.requestId, requestId))).limit(1);
      if (duplicate) throw new ConflictError("Assistant request already submitted.", "AI_REQUEST_EXISTS");

      const [clock] = (await tx.execute<{ now: string; monthStart: string }>(sql`
        SELECT instant::text AS now, date_trunc('month', instant, 'UTC')::text AS "monthStart"
        FROM (SELECT statement_timestamp() AS instant) clock
      `)).rows;
      if (!clock) throw new Error("Assistant usage clock is unavailable.");
      const { now, monthStart } = clock;
      const [totals] = (await tx.execute<{
        monthlyRequests: number; tokens: string; cost: string; recent: number; active: number;
      }>(sql`
        SELECT count(*) FILTER (WHERE created_at >= ${monthStart}::timestamptz)::int AS "monthlyRequests",
          coalesce(sum(tokens) FILTER (WHERE created_at >= ${monthStart}::timestamptz), 0)::text AS tokens,
          coalesce(sum(cost_micros) FILTER (WHERE created_at >= ${monthStart}::timestamptz), 0)::text AS cost,
          count(*) FILTER (WHERE created_at > ${now}::timestamptz - interval '1 minute')::int AS recent,
          count(*) FILTER (WHERE status <> 'settled' AND expires_at > ${now}::timestamptz)::int AS active
        FROM ai_usage_requests
        WHERE business_id = ${businessId}
          AND created_at >= least(${monthStart}::timestamptz, ${now}::timestamptz - interval '1 minute')
      `)).rows;
      if (!totals) throw new Error("Assistant usage totals are unavailable.");
      if (totals.monthlyRequests >= policy.monthlyRequests ||
          BigInt(totals.tokens) + BigInt(maximum.tokens) > BigInt(policy.monthlyTokens) ||
          BigInt(totals.cost) + BigInt(maximum.costMicros) > BigInt(policy.monthlyCostMicros)) {
        quotaExceeded("AI_MONTHLY_LIMIT");
      }
      if (totals.recent >= policy.requestsPerMinute) quotaExceeded("AI_RATE_LIMIT");
      if (totals.active >= policy.concurrentRequests) quotaExceeded("AI_CONCURRENCY_LIMIT");

      const createdAt = new Date(now);
      await tx.insert(requests).values({
        businessId, requestId, actorUserId, provider, model,
        status: "reserved", ...maximum, createdAt,
        expiresAt: new Date(createdAt.getTime() + 2 * policy.timeoutMs),
      });
    });
  },

  async finish(key, usage) {
    const identity = and(eq(requests.businessId, key.businessId), eq(requests.requestId, key.requestId),
      eq(requests.status, "reserved"));
    const updated = usage && await db.update(requests).set({
      ...usage, status: "settled", finishedAt: sql`statement_timestamp()`,
    }).where(and(identity, sql`${requests.tokens} >= ${usage.tokens}`,
      sql`${requests.costMicros} >= ${usage.costMicros}`)).returning({ requestId: requests.requestId });
    if (updated?.length) return;

    // Ambiguous failures retain the reserved maximum. A retry cannot turn an
    // unknown provider charge into free allowance or spend the same ID again.
    await db.update(requests).set({ status: "indeterminate", finishedAt: sql`statement_timestamp()` })
      .where(identity);
  },
};
