export type EventName =
  | "homepage_viewed"
  | "feature_viewed"
  | "industry_viewed"
  | "pricing_viewed"
  | "product_demo_started"
  | "product_demo_completed"
  | "billing_interval_changed"
  | "plan_selected"
  | "signup_started"
  | "signup_completed"
  | "business_created"
  | "trial_started"
  | "contact_sales_started"
  | "contact_sales_submitted"
  | "pos_opened"
  | "checkout_started"
  | "payment_failed"
  | "subscription_activated"
  | "subscription_renewed"
  | "onboarding_completed"
  | "first_product_created"
  | "first_sale_completed"
  | "trial_expired";
// Only event names cross the boundary. No third-party transport.
export function track(name: EventName) {
  window.dispatchEvent(new CustomEvent("ezpos:event", { detail: name }));
}
