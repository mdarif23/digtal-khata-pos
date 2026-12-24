import { expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { posLink, StoreActions, storeState } from "./store-actions";
import type { StoreAccess, StorefrontStatus } from "@/lib/api/online-store";

it("distinguishes a paused store from an initial draft in both languages", () => {
  expect(storeState("draft", null, false)).toBe("Draft");
  expect(storeState("draft", 1, false)).toBe("Paused");
  expect(storeState("draft", 1, true)).toBe("বন্ধ");
  expect(storeState("suspended", 2, true)).toBe("স্থগিত");
});
it("only exposes public links on live stores and gates draft previews", () => {
  const html = (status: StorefrontStatus, design = true) =>
    renderToStaticMarkup(
      createElement(StoreActions, {
        business: 7,
        store: { id: 23, status, subdomain: "test" },
        access: { design } as StoreAccess,
      }),
    );
  expect(html("published")).toContain("View live");
  expect(html("published", false)).not.toContain("Preview");
  expect(html("draft")).toContain("Preview");
  expect(html("draft")).not.toContain("Copy link");
  expect(html("suspended")).not.toContain("Preview");
  expect(html("suspended")).not.toContain("View live");
});
it("scopes order links without misrepresenting business-wide POS modules", () => {
  const url = new URL(posLink(7, 23, "/online-orders", "confirmation"));
  expect(Object.fromEntries(url.searchParams)).toEqual({
    business: "7",
    storefrontId: "23",
    queue: "confirmation",
  });
  expect(new URL(posLink(7, 23, "/customer")).searchParams.has("storefrontId")).toBe(false);
});
