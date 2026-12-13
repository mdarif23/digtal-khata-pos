import "server-only";
import { cache } from "react";
import {
  subscriptionPlansArraySchema,
  type SubscriptionPlan,
} from "@/lib/validations/subscription-plan";

export type SubscriptionPlansResult =
  { status: "ok"; plans: SubscriptionPlan[] } | { status: "unavailable" };

// Deduplicate only within a request.
export const getSubscriptionPlans = cache(
  async (): Promise<SubscriptionPlansResult> => {
    const baseUrl =
      process.env.API_BASE_URL ??
      process.env.NEXT_PUBLIC_API_BASE_URL ??
      "http://localhost:3000";
    if (!baseUrl) return { status: "unavailable" };

    try {
      const response = await fetch(
        new URL("/api/subscription-plans", baseUrl),
        {
          cache: "no-store",
          signal: AbortSignal.timeout(4000),
          headers: { Accept: "application/json" },
        },
      );
      if (!response.ok) return { status: "unavailable" };

      const data: unknown = await response.json();
      const parsed = subscriptionPlansArraySchema.safeParse(data);
      return parsed.success
        ? { status: "ok", plans: parsed.data }
        : { status: "unavailable" };
    } catch {
      return { status: "unavailable" };
    }
  },
);
