import { and, asc, eq, ne } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { subscriptionPlans } from "../../db/schema/subscriptionPlans.js";

export const publicPlanCondition = and(
  eq(subscriptionPlans.isActive, true),
  ne(subscriptionPlans.slug, "test-plan"),
);

/**
 * Public catalog for the marketing website's pricing page.
 * Returns only active plans and only the fields needed for public display —
 * never internal flags or timestamps.
 */
export async function getPublicSubscriptionPlans() {
  return db
    .select({
      id: subscriptionPlans.id,
      name: subscriptionPlans.name,
      slug: subscriptionPlans.slug,
      description: subscriptionPlans.description,
      interval: subscriptionPlans.interval,
      price: subscriptionPlans.price,
      currency: subscriptionPlans.currency,
      limits: subscriptionPlans.limits,
      features: subscriptionPlans.features,
      trialDays: subscriptionPlans.trialDays,
      isPopular: subscriptionPlans.isPopular,
      supportLevel: subscriptionPlans.supportLevel,
    })
    .from(subscriptionPlans)
    .where(publicPlanCondition)
    .orderBy(asc(subscriptionPlans.sortOrder), asc(subscriptionPlans.price));
}
