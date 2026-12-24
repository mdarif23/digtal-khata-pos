import { afterEach, describe, expect, it, vi } from "vitest";
import { createStorefrontKey, fetchStorefrontKeys } from "./integrations";
import { clearAccessToken } from "./auth";
import { fetchWebhookEndpoints } from "./webhooks";

/**
 * Regression: gated endpoints (403 PLAN_LIMIT/feature) return a failure
 * envelope WITHOUT a data key. The old unwrap passed the whole error object
 * through as `data`, so list components crashed on `.map is not a function`.
 * The fix: failures carry ok=false, the server message, and NO data.
 */
describe("integrations/webhooks clients — failure envelopes", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearAccessToken();
  });

  it("fetchStorefrontKeys: 403 envelope returns ok=false and NO data", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            success: false,
            message: "This plan does not include storefront API access.",
          }),
          { status: 403 },
        ),
      ),
    );
    const result = await fetchStorefrontKeys(1);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(403);
    expect(result.message).toBe(
      "This plan does not include storefront API access.",
    );
    expect(result.data).toBeUndefined();
  });

  it("fetchWebhookEndpoints: 403 envelope returns ok=false and NO data", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            success: false,
            message: "This plan does not include advanced webhooks.",
          }),
          { status: 403 },
        ),
      ),
    );
    const result = await fetchWebhookEndpoints(1);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(403);
    expect(result.data).toBeUndefined();
  });

  it("shares a single refresh across concurrent reads and retries only once", async () => {
    let refreshes = 0;
    let reads = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if (url.includes("/auth/refresh")) {
        refreshes++;
        return Response.json({ accessToken: "renewed" });
      }
      reads++;
      return new Headers(init.headers).get("Authorization") === "Bearer renewed"
        ? Response.json({ success: true, data: [] })
        : new Response("{}", { status: 401 });
    }));
    const results = await Promise.all([fetchStorefrontKeys(1), fetchStorefrontKeys(1)]);
    expect(results.every(r => r.ok)).toBe(true);
    expect([refreshes, reads]).toEqual([1, 4]);
  });

  it("rejects unreadable lists and unsuccessful 200 responses", async () => {
    for (const body of ["invalid", '{"success":false}', '{"success":true,"data":{}}']) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
      expect(await fetchStorefrontKeys(1)).toMatchObject({ ok: false });
    }
  });

  it("sends live acknowledgement once and never retries a failed write", async () => {
    const send = vi.fn().mockResolvedValue(new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", send);
    const result = await createStorefrontKey(1, {
      name: "Catalog", scopes: ["products:read"], acknowledgeLiveData: true,
    });
    expect(result.ok).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0]![1].body).acknowledgeLiveData).toBe(true);
  });

  it("checks a receipt after a lost response without repeating a live write",async()=>{
    const send=vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(Response.json({success:true,data:{status:201}}));
    vi.stubGlobal("fetch",send);
    const result=await createStorefrontKey(1,{name:"My Shop",scopes:["products:read"],acknowledgeLiveData:true});
    expect(send).toHaveBeenCalledTimes(2);
    const id=new URL(send.mock.calls[0]![0]).searchParams.get("operationId");
    expect(send.mock.calls[1]![0]).toContain("/channel-operations/"+id);
    expect(send.mock.calls[1]![1].method).toBe("GET");
    expect(result.message).toContain("Request completed");
    expect(result.data).toBeUndefined();
  });
  it("still unwraps {success,data} envelopes on success", async () => {
    const keys = [
      { id: 3, name: "K", publishableKey: "ezpos_pk_x", scopes: [], createdAt: "" },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ success: true, data: keys }), {
          status: 200,
        }),
      ),
    );
    const result = await fetchStorefrontKeys(1);
    expect(result.ok).toBe(true);
    expect(result.data?.[0]?.id).toBe(3);
  });
});
