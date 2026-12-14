import { env } from "../../config/env.js";
import type { Request, Response } from "express";
import * as subscriptionPlansService from "./subscriptionPlans.service.js";

export async function getSubscriptionPlans(_req: Request, res: Response) {
  try {
    const plans = await subscriptionPlansService.getPublicSubscriptionPlans();
    const onlinePayment =
      env.paymentProvider === "sslcommerz" &&
      (!env.sslcommerzSandbox || !env.isProduction) &&
      Boolean(env.sslcommerzStoreId && env.sslcommerzStorePassword);
    res.json(
      plans.map((plan) => ({
        ...plan,
        signupTrialDays: plan.slug === env.trialPlanSlug ? env.trialDays : null,
        onlinePayment,
        checkoutMode: onlinePayment ? (env.sslcommerzSandbox ? "sandbox" : "live") : "disabled",
      })),
    );
  } catch (err) {
    // Log the real error server-side; return a generic message so database
    // details never reach the client.
    console.error("Failed to load subscription plans:", err);
    res.status(500).json({
      success: false,
      message: "Unable to load subscription plans right now.",
    });
  }
}
