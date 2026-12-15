import { it, expect, vi, afterEach } from "vitest";
import {
  changePlan,
  fetchPayments,
  fetchInvoices,
  checkoutDestination,
  verifyPayment,
  fetchPublicPlans,
  renewSubscription,
  cancelSubscription,
  reactivateSubscription,
} from "./portal";
import { createBusiness, signUp, signIn, clearAccessToken } from "./auth";
import {
  fetchBusiness,
  fetchSubscription,
  resendVerificationEmail,
  resetPassword,
} from "./account";
import { submitContactMessage } from "./support";

afterEach(() => {
  vi.unstubAllGlobals();
  clearAccessToken();
});
function fixture(body: unknown, status = 200) {
  const request = vi
    .fn()
    .mockResolvedValue(new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", request);
  return request;
}
it("sends the intended interval and price with a scoped plan change", async () => {
  const request = fixture({
    success: true,
    data: { outcome: "trial_plan_changed" },
  });
  const quote = { price: 50, currency: "BDT", interval: "monthly" as const };
  const response = await changePlan(42, 8, quote);
  const [url, init] = request.mock.calls[0];
  expect(url).toContain("/businesses/42/subscription/change-plan");
  expect(init.headers.get("X-Business-Id")).toBe("42");
  expect(JSON.parse(init.body)).toEqual({ planId: 8, quote });
  expect(response.data?.outcome).toBe("trial_plan_changed");
});
it("shows a rejected plan and never treats a failed verification as activation", async () => {
  fixture({ success: false, message: "Unavailable" }, 403);
  const refused = await changePlan(23, 8);
  expect(refused.ok).toBe(false);
  expect(refused.message).toBe("Unavailable");
  fixture({ success: false, data: { verified: true } }, 409);
  expect((await verifyPayment(23, 5, "fixture")).data).toBeUndefined();
});
it("handles registration conflict and failed login", async () => {
  fixture({ message: "Duplicate" }, 409);
  expect(
    (
      await signUp({
        email: "test@example.com",
        fullName: "Test Shop",
        password: "fixture-only",
      })
    ).ok,
  ).toBe(false);
  fixture({}, 401);
  expect(
    (await signIn({ email: "test@example.com", password: "fixture-only" })).ok,
  ).toBe(false);
});
it("distinguishes an eligible trial from skipped activation", async () => {
  for (const trial of [true, false]) {
    fixture(
      {
        business: { id: 10 },
        subscription: { trial, status: trial ? "trialing" : "none" },
      },
      201,
    );
    expect((await createBusiness({ name: "Example" })).trialStarted).toBe(
      trial,
    );
  }
});
it("support requires a created response and handles transport failure", async () => {
  const message = {
    name: "Test",
    email: "test@example.com",
    subject: "Setup",
    message: "Fixture only",
  };
  fixture({}, 201);
  expect((await submitContactMessage(message)).ok).toBe(true);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  expect((await submitContactMessage(message)).ok).toBe(false);
});
it("rejects a malformed public catalog in the authenticated portal", async () => {
  fixture({ plans: "unavailable" });
  expect((await fetchPublicPlans()).ok).toBe(false);
});

it("loads settings for the selected business only", async () => {
  const request = fixture({
    success: true,
    business: { id: 42, name: "Example", currency: "BDT" },
  });
  const result = await fetchBusiness(42);
  const [url, init] = request.mock.calls[0];
  expect(url).toContain("/api/businesses/42");
  expect(init.headers.get("X-Business-Id")).toBe("42");
  expect(result.data?.business.currency).toBe("BDT");
});
it("preserves verification throttling and network errors", async () => {
  fixture({ success: false }, 429);
  expect(await resendVerificationEmail()).toMatchObject({
    ok: false,
    status: 429,
  });
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
  expect(await resendVerificationEmail()).toMatchObject({
    ok: false,
    status: 0,
  });
});
it("posts reset credentials in the request body and handles an expired link", async () => {
  const request = fixture({ success: false }, 400);
  expect((await resetPassword("sample-token", "sample-password")).ok).toBe(
    false,
  );
  const [url, init] = request.mock.calls[0];
  expect(url).toMatch(/\/api\/auth\/reset-password$/);
  expect(init.method).toBe("POST");
  expect(JSON.parse(init.body)).toEqual({
    token: "sample-token",
    password: "sample-password",
  });
});

it("does not report a signup or trial from incomplete responses", async () => {
  fixture({ success: false }, 201);
  expect(
    (
      await signUp({
        email: "fixture@example.invalid",
        fullName: "Example",
        password: "fixture-only",
      })
    ).ok,
  ).toBe(false);
  for (const id of [0, undefined, "42", -1]) {
    fixture(
      { business: { id }, subscription: { trial: true, status: "trialing" } },
      201,
    );
    expect(await createBusiness({ name: "Sample" })).toMatchObject({
      ok: false,
      trialStarted: false,
      businessId: undefined,
    });
  }
  fixture(
    { business: { id: 1 }, subscription: { trial: true, status: "expired" } },
    201,
  );
  expect((await createBusiness({ name: "Sample" })).trialStarted).toBe(false);
});
it("rejects the wrong business and partial subscription data", async () => {
  fixture({ success: true, business: { id: 23 } });
  expect((await fetchBusiness(42)).ok).toBe(false);
  fixture({ success: true, subscription: { trial: true, status: "trialing" } });
  expect((await fetchSubscription(42)).ok).toBe(false);
});
it("rejects a declined or mismatched verification even over HTTP 200", async () => {
  for (const body of [
    {
      success: false,
      data: { verified: true, paymentId: 7, alreadyVerified: false },
    },
    {
      success: true,
      data: { verified: true, paymentId: 8, alreadyVerified: false },
    },
    { success: true, data: { paymentId: 7, verified: "false" } },
  ]) {
    fixture(body);
    const result = await verifyPayment(42, 7, "fixture");
    expect(result.ok).toBe(false);
    expect(result.data).toBeUndefined();
  }
});
it("does not retry a renewal conflict or change tenant for a cancellation", async () => {
  const req = fixture({ success: false, message: "Pending invoice" }, 409);
  expect((await renewSubscription(42)).ok).toBe(false);
  expect(req).toHaveBeenCalledTimes(1);
  for (const action of [
    () => cancelSubscription(42, true),
    () => cancelSubscription(42, false),
    () => reactivateSubscription(42),
  ]) {
    const post = fixture({ success: false }, 403);
    expect((await action()).ok).toBe(false);
    const [url, opts] = post.mock.calls[0];
    expect(url).toContain("/businesses/42/subscription/");
    expect(opts.headers.get("X-Business-Id")).toBe("42");
    expect(post).toHaveBeenCalledTimes(1);
  }
});
it("treats a refused email request as a failure even on HTTP 200", async () => {
  fixture({ success: false });
  expect((await resendVerificationEmail()).ok).toBe(false);
});

it("checks invoice and provider details before leaving billing", () => {
  const invoice = { total: 500, currency: "BDT", status: "pending" };
  const gatewayUrl = "https://sandbox.sslcommerz.com/fixture";
  const session = {
    paymentId: 7,
    amount: 500,
    currency: "BDT",
    gatewayUrl,
    idempotencyKey: "test",
  };
  expect(checkoutDestination(invoice, session, "sandbox")).toBe(gatewayUrl);
  expect(checkoutDestination(invoice, session, "live")).toBeNull();
  const live = { ...session, gatewayUrl: "https://securepay.sslcommerz.com/fixture" };
  expect(checkoutDestination(invoice, live, "sandbox")).toBeNull();
  expect(checkoutDestination(invoice, live, "live")).toBe(live.gatewayUrl);
  for (const change of [
    { gatewayUrl: "https://example.invalid" },
    { gatewayUrl: "http://sandbox.sslcommerz.com" },
    { gatewayUrl: "bad" },
    { amount: 501 },
    { currency: "USD" },
    { paymentId: 0 },
  ]) {
    expect(checkoutDestination(invoice, { ...session, ...change })).toBeNull();
  }
  expect(
    checkoutDestination({ ...invoice, status: "paid" }, session),
  ).toBeNull();
});

it("rejects incomplete payment and invoice amounts but allows empty history", async () => {
  for (const list of [fetchPayments, fetchInvoices]) {
    fixture({
      success: true,
      data: [{ id: 7, status: "succeeded", currency: "BDT" }],
    });
    expect((await list(42)).ok).toBe(false);
    fixture({ success: true, data: [] });
    expect((await list(42)).data).toEqual([]);
  }
});
