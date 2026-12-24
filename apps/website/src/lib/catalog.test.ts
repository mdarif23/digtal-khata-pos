import { it, expect } from "vitest";
import {
  displayPlans,
  catalog,
  trialLabel,
  saving,
  matchesIntent,
  fits,
} from "./catalog";
import {
  subscriptionPlanSchema,
  subscriptionPlansArraySchema,
} from "./validations/subscription-plan";
import { signUpSchema } from "./validations/auth";
import { contactSchema } from "./validations/contact";
import { titles } from "./seo";
import { features, industries } from "./workflows";
import { label } from "./labels";
const basic = subscriptionPlanSchema.parse({
  id: 1,
  name: "Sample",
  slug: "test",
  price: 100,
  currency: "BDT",
  interval: "monthly",
  features: { exports: true },
  limits: { maxUsers: 3, maxLocations: 1, maxProducts: 50 },
});
const year = { ...basic, id: 2, price: 1000, interval: "yearly" as const };
const needs = {
  locations: 1,
  users: 2,
  products: 40,
  online: false,
  required: ["exports"],
};
it("filters disabled plans and separates the configured trial", () => {
  const list = subscriptionPlansArraySchema.parse([
    year,
    { ...basic, isActive: false },
    { ...basic, signupTrialDays: 14 },
  ]);
  expect(catalog(list).intervals).toEqual(["yearly"]);
  expect(catalog(list).paid).toEqual([year]);
  expect(catalog([]).intervals).toEqual([]);
});
it("formats annual savings without changing the numeric quote", () => {
  const [monthly, yearly] = displayPlans([basic, year], true);
  expect(monthly.displaySaving).toBeNull();
  expect(yearly.displaySaving).toContain("২০০");
  expect(yearly.displayPrice).toContain("১,০০০");
  expect(matchesIntent(yearly, "2:yearly:BDT:1000")).toBe(true);
  expect(displayPlans([year], false)[0].displaySaving).toBeNull();
  expect(
    displayPlans([{ ...basic, currency: "USD" }], false)[0].displayPrice,
  ).toContain("USD");
});
it("requires comparable annual terms", () => {
  expect(saving(year, [basic])).toBe(200);
  for (const p of [
    { ...basic, currency: "USD" },
    { ...basic, features: {} },
    { ...basic, limits: null },
    { ...basic, supportLevel: "phone" },
  ])
    expect(saving(year, [p])).toBe(0);
});
it("requires positive evidence for recommendations", () => {
  expect(fits(basic, needs)).toBe(true);
  expect(fits({ ...basic, limits: {} }, { ...needs, products: 99999 })).toBe(true);
  expect(fits({ ...basic, limits: null }, needs)).toBe(false);
  for (const n of [
    { users: 4 },
    { locations: 2 },
    { products: 51 },
    { online: true },
    { required: ["advancedReports"] },
  ])
    expect(fits(basic, { ...needs, ...n })).toBe(false);
});
it("does not silently substitute changed prices or periods", () => {
  expect(matchesIntent(year, "2:yearly:BDT:1000")).toBe(true);
  expect(matchesIntent(year, "2:monthly:BDT:1000")).toBe(false);
  expect(matchesIntent({ ...year, price: 1200 }, "2:yearly:BDT:1000")).toBe(
    false,
  );
});
it("uses an account CTA when trial is unconfirmed", () => {
  expect(trialLabel(undefined, false)).toBe("Create account");
  expect(trialLabel(14, true)).toContain("১৪");
  expect(label(true, "Password")).toBe("পাসওয়ার্ড");
});
it("directories cover all workflows in both locales", () => {
  for (const bn of [true, false]) {
    const paths = titles(bn);
    for (const k of Object.keys(features))
      expect(
        paths[k === "integrations" ? "/integrations" : "/features/" + k],
      ).toBeTruthy();
    for (const k of Object.keys(industries))
      expect(paths["/industries/" + k]).toBeTruthy();
  }
});
it("rejects malformed prices and incomplete inquiries", () => {
  expect(
    subscriptionPlanSchema.safeParse({ ...basic, price: -1 }).success,
  ).toBe(false);
  expect(contactSchema.safeParse({ email: "bad" }).success).toBe(false);
  expect(
    signUpSchema.safeParse({
      fullName: "Test Shop",
      email: "shop@example.com",
      businessName: "Test",
      phone: "",
      password: "abc12345",
      confirmPassword: "abc12346",
    }).success,
  ).toBe(false);
});

it("keeps an explicit terminal cap and leaves older plans uncapped", () => {
  expect(basic.limits?.maxTerminals).toBeUndefined();
  expect(subscriptionPlanSchema.parse({ ...basic, limits: { maxTerminals: 3 } }).limits?.maxTerminals).toBe(3);
  expect(subscriptionPlanSchema.safeParse({ ...basic, limits: { maxTerminals: 0 } }).success).toBe(false);
});
