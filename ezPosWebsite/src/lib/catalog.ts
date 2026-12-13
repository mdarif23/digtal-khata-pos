import type { SubscriptionPlan as Plan } from "@/lib/validations/subscription-plan";
export function catalog<
  T extends Pick<
    Plan,
    "isActive" | "signupTrialDays" | "slug" | "interval" | "onlinePayment"
  >,
>(plans: T[]) {
  const active = plans.filter((p) => p.isActive !== false);
  const trial = active.find((p) => p.signupTrialDays);
  const paid = active.filter(
    (p) =>
      !p.signupTrialDays &&
      !(p.signupTrialDays === undefined && p.slug === "free-trial"),
  );
  return {
    trial,
    paid,
    intervals: [...new Set(paid.map((p) => p.interval))],
    onlinePayment: active[0]?.onlinePayment,
  };
}
export function trialLabel(days: number | undefined | null, bn: boolean) {
  return days
    ? bn
      ? days.toLocaleString("bn-BD") + " দিন ফ্রি ব্যবহার করুন"
      : "Start " + days + "-day free trial"
    : bn
      ? "অ্যাকাউন্ট খুলুন"
      : "Create account";
}
export const flags = {
  multiLocation: ["Multiple locations", "একাধিক শাখা"],
  advancedReports: ["Advanced reports", "উন্নত রিপোর্ট"],
  exports: ["Data export", "তথ্য রপ্তানি"],
  hostedStorefront: ["Hosted online store", "অনলাইন স্টোর"],
  woocommerceIntegration: ["WooCommerce", "WooCommerce"],
  storefrontApi: ["Storefront API", "স্টোরফ্রন্ট API"],
  advancedWebhooks: ["Webhooks", "ওয়েবহুক"],
  storefrontCustomDomains: ["Custom domains", "নিজস্ব ডোমেইন"],
  storefrontAnalytics: ["Store analytics", "স্টোর বিশ্লেষণ"],
  premiumThemes: ["Premium themes", "প্রিমিয়াম থিম"],
  mediaLibrary: ["Media library", "মিডিয়া লাইব্রেরি"],
  mediaEditing: ["Media editing", "মিডিয়া সম্পাদনা"],
};
export const limits = {
  maxLocations: ["Locations", "শাখা"],
  maxUsers: ["Users", "ব্যবহারকারী"],
  maxProducts: ["Products", "পণ্য"],
  maxConnectedStores: ["Connections", "সংযোগ"],
  maxStorefronts: ["Online stores", "অনলাইন স্টোর"],
  maxWebhookEndpoints: ["Webhook endpoints", "ওয়েবহুক ঠিকানা"],
  maxCustomDomains: ["Domains", "ডোমেইন"],
  maxMediaStorageMb: ["Storage (MB)", "স্টোরেজ (MB)"],
};
export type Needs = {
  locations: number;
  users: number;
  products: number;
  online: boolean;
  required: string[];
};
export function fits(p: Plan, n: Needs) {
  const l = p.limits,
    f = p.features;
  return (
    p.isActive !== false &&
    !p.signupTrialDays &&
    !!l &&
    (l.maxLocations ?? 0) >= n.locations &&
    (l.maxUsers ?? 0) >= n.users &&
    (l.maxProducts ?? 0) >= n.products &&
    (n.locations === 1 || f?.multiLocation === true) &&
    (!n.online ||
      !!(
        (f?.hostedStorefront && l.maxStorefronts) ||
        ((f?.woocommerceIntegration || f?.storefrontApi) &&
          l.maxConnectedStores)
      )) &&
    n.required.every((key) => f?.[key] === true)
  );
}
export function saving(year: Plan, plans: Plan[]) {
  if (year.interval !== "yearly" || !year.limits || !year.features) return 0;
  const normalize = (p: Plan) =>
    p.name
      .toLowerCase()
      .replace(/\b(monthly|annual|yearly)\b/g, "")
      .trim();
  const same = (a: object, b: object) =>
    JSON.stringify(Object.entries(a).sort()) ===
    JSON.stringify(Object.entries(b).sort());
  const matches = plans.filter(
    (p) =>
      p.interval === "monthly" &&
      p.currency === year.currency &&
      normalize(p) === normalize(year) &&
      p.supportLevel === year.supportLevel &&
      p.limits &&
      p.features &&
      same(p.limits, year.limits!) &&
      same(p.features, year.features!),
  );
  return matches.length === 1
    ? Math.max(0, Math.round((matches[0].price * 12 - year.price) * 100) / 100)
    : 0;
}
// Produce display strings once with the server's public catalog. Keep the
// numeric quote intact for plan selection and server-side price checks.
export function displayPlans(plans: Plan[], bn: boolean) {
  const formats = new Map<string, Intl.NumberFormat>();
  return plans.map((plan) => {
    const { currency } = plan;
    let format = formats.get(currency);
    if (!format) {
      format = new Intl.NumberFormat(bn ? "bn-BD" : "en-BD", {
        style: "currency",
        currencyDisplay: currency === "BDT" ? "narrowSymbol" : "code",
        currency,
        maximumFractionDigits: 2,
        minimumFractionDigits: 0,
      });
      formats.set(currency, format);
    }
    const discount = saving(plan, plans);
    return {
      ...plan,
      displayPrice: format.format(plan.price),
      displaySaving: discount > 0 ? format.format(discount) : null,
    };
  });
}

export function matchesIntent(
  p: Pick<Plan, "id" | "interval" | "currency" | "price">,
  intent: string | null,
) {
  return intent === [p.id, p.interval, p.currency, p.price].join(":");
}
export function remember(p: Plan) {
  localStorage.setItem(
    "ez-plan",
    [p.id, p.interval, p.currency, p.price].join(":"),
  );
}
