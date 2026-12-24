import { it, expect } from "vitest";
import sitemap from "@/app/sitemap";
import { origin, alternate, description } from "./seo";
import { accountText } from "./account-text";
it("lists each public canonical URL once and links only indexed alternatives", () => {
  const entries = sitemap();
  const urls = new Set(entries.map((e) => e.url));
  expect(urls.size).toBe(entries.length);
  for (const entry of entries) {
    expect(new URL(entry.url).pathname).not.toMatch(
      /^\/(account|saas-admin|sign-in|sign-up|payment|onboarding|dashboard)/,
    );
    const choices = Object.values(entry.alternates!.languages!);
    expect(choices).toContain(entry.url);
    for (const link of choices) expect(urls.has(String(link))).toBe(true);
  }
  expect(alternate("/demo")).toEqual({
    en: origin + "/demo",
    bn: origin + "/demo?lang=bn",
  });
  for (const path of ["/terms", "/privacy", "/refund-policy"])
    expect(urls.has(origin + path + "?lang=bn")).toBe(true);
  expect(urls.has(origin + "/developers?lang=bn")).toBe(false);
});
it("describes each sales journey in both languages", () => {
  const paths = ["/", "/pricing", "/demo", "/contact-sales"];
  for (const path of paths) expect(description(path, true)).toMatch(/[অ-হ]/);
  expect(new Set(paths.map((path) => description(path, false))).size).toBe(4);
});
it("translates known states while preserving unknown values", () => {
  expect(accountText(true, "monthly")).toBe("মাসিক");
  expect(accountText(false, "monthly")).toBe("monthly");
  for (const value of ["custom_status", "constructor", "__proto__"])
    expect(accountText(true, value)).toBe(value);
});
