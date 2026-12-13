import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchStorefronts,fetchStoreWorkspace,fetchStorefrontAnalytics,createStorePreview,
  testCheckout,
  updatePaymentMethods,
  createStorefront,
  checkSubdomainAvailability,
  presignMedia,
} from "./online-store";

/**
 * Envelope handling + error paths for the Online Store portal client
 * (same regression surface as portal.test.ts).
 */
describe("online store client", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("unwraps {success,data} envelopes for list endpoints", async () => {
    const stores = [{ id: 1, name: "Shop", subdomain: "shop" }];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ success: true, data: stores }), {
          status: 200,
        }),
      ),
    );
    const result = await fetchStorefronts(7);
    expect(result.ok).toBe(true);
    expect(Array.isArray(result.data)).toBe(true);
    expect(result.data?.[0]?.name).toBe("Shop");
    // X-Business-Id header is attached from the argument.
    const init = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]?.[1];
    expect(init.headers.get("X-Business-Id")).toBe("7");
  });

  it("keeps workspace, previous period and preview requests business scoped",async()=>{
    const mock=vi.fn().mockImplementation(()=>Promise.resolve(Response.json({success:true,data:{}})));
    vi.stubGlobal("fetch",mock);
    await fetchStoreWorkspace(7);
    await fetchStorefrontAnalytics(7,11,7,true);
    await createStorePreview(7,11);
    expect(mock.mock.calls.map(([url])=>url.split("/businesses/")[1])).toEqual([
      "7/storefronts?workspace=1","7/storefronts/11/analytics?days=7&period=previous","7/storefronts/11/preview-token"
    ]);
    for(const [,options] of mock.mock.calls)expect(options.headers.get("X-Business-Id")).toBe("7");
    expect(mock.mock.calls[2][1].method).toBe("POST");
  });

  it("sends simulations only to the authenticated store test route",async()=>{
    const mock=vi.fn().mockResolvedValue(Response.json({success:true,data:{test:true,total:100}}));
    vi.stubGlobal("fetch",mock);
    const res=await testCheckout(7,8,{storePickup:true,city:"",area:"",paymentMethod:"cod",lines:[{variantId:4,quantity:1}]});
    expect(res.data?.test).toBe(true);
    expect(mock.mock.calls[0][0]).toMatch(/businesses\/7\/storefronts\/8\/test-checkout$/);
    expect(mock.mock.calls[0][1].headers.get("X-Business-Id")).toBe("7");
  });

  it("preserves explicit false for pickup and delivery cash choices",async()=>{
    const mock=vi.fn().mockResolvedValue(Response.json({success:true,data:[]}));
    vi.stubGlobal("fetch",mock);
    const methods=[{method:"cod" as const,enabled:false,cashAtPickup:false}];
    await updatePaymentMethods(1,2,methods);
    expect(JSON.parse(mock.mock.calls[0][1].body)).toEqual({methods});
  });

  it("creates stores with a JSON body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            success: true,
            data: { id: 3, name: "New", subdomain: "new" },
          }),
          { status: 201 },
        ),
      ),
    );
    const result = await createStorefront(7, { name: "New", themeId: "aura-fashion" });
    expect(result.ok).toBe(true);
    expect(result.data?.id).toBe(3);
    const [path, init] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(String(path)).toContain("/api/businesses/7/storefronts");
    expect(JSON.parse(init.body)).toEqual({ name: "New", themeId: "aura-fashion" });
  });

  it("surfaces backend error messages for 4xx responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ success: false, message: "That subdomain is already taken." }),
          { status: 409 },
        ),
      ),
    );
    const result = await checkSubdomainAvailability(7, "taken");
    expect(result.ok).toBe(false);
    expect(result.status).toBe(409);
    expect(result.message).toBe("That subdomain is already taken.");
  });

  it("returns a friendly message when the server is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError("network down")),
    );
    const result = await presignMedia(7, {
      fileName: "a.png",
      contentType: "image/png",
      sizeBytes: 10,
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(0);
    expect(result.message.length).toBeGreaterThan(0);
  });
});
