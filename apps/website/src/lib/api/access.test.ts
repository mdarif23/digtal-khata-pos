import { afterEach, expect, it, vi } from "vitest";
import { clearAccessToken, fetchMe, refreshDelay, refreshSession } from "./auth";
import { adminGrantTrial, fetchSubscriptions } from "./saas-admin";
import { fetchOpenSubscription } from "./portal";

afterEach(() => {
  clearAccessToken();
  vi.unstubAllGlobals();
});

it("keeps a temporary account outage distinct from a signed-out user", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetch);
  expect(await fetchMe()).toBeUndefined();
  expect(await fetchMe()).toBeNull();
});

it("retries interrupted session restoration without classifying a timeout as logout", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("Timeout", "TimeoutError")));
  expect(await refreshSession()).toBe(false);
  expect(refreshDelay()).toBeGreaterThan(0);
});

it("shows the plan prerequisite when a grant error has no data field", async () => {
  const message = "Create or activate the free-trial plan.";
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ success: false, message }, { status: 404 })));
  expect(await adminGrantTrial(4, 14)).toEqual({ ok: false, status: 404, message });
});

it("shares a refresh for expired subscription reads and retains the selected business", async () => {
  let refreshes = 0;
  const reads: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.includes("/api/auth/refresh")) {
      refreshes++;
      return Response.json({ accessToken: "renewed" });
    }
    const headers = new Headers(init.headers);
    const admin = url.includes("/api/saas/");
    reads.push(headers.get("X-Business-Id") ?? "admin");
    if (headers.get("Authorization") !== "Bearer renewed") return new Response(null, { status: 401 });
    return Response.json({ success: true, data: admin ? [] : { status: "trialing" } });
  });
  const [portal, admin] = await Promise.all([fetchOpenSubscription(4), fetchSubscriptions()]);
  expect(portal.data?.status).toBe("trialing");
  expect(admin.data).toEqual([]);
  expect(refreshes).toBe(1);
  expect(reads.sort()).toEqual(["4", "4", "admin", "admin"]);
});

it("never replays an uncertain admin grant or confirms a truncated response", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(new Response('{"success":'))
    .mockResolvedValueOnce(Response.json({ success: false, message: "Trial unavailable." }));
  vi.stubGlobal("fetch", fetch);
  expect((await adminGrantTrial(4, 14)).status).toBe(401);
  expect((await adminGrantTrial(4, 14)).ok).toBe(false);
  expect((await adminGrantTrial(4, 14)).message).toBe("Trial unavailable.");
  expect(fetch).toHaveBeenCalledTimes(3);
});
