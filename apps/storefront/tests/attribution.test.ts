import { afterEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "../src/proxy";
import { POST as checkout } from "../src/app/api/checkout/route";
import { POST as analytics } from "../src/app/api/analytics/route";

afterEach(() => vi.unstubAllGlobals());

it("resolves the storefront for both measurement and checkout", async () => {
  const fetcher = vi.fn().mockResolvedValue(Response.json({
    data: {resolved:true, storefront:{storefrontId:9}}
  }));
  vi.stubGlobal("fetch",fetcher);
  for (const path of ["/api/checkout","/api/analytics"]) {
    const res = await proxy(new NextRequest("http://shop.example.test"+path,{
      method:"POST", headers:{host:"shop.example.test"},
    }));
    expect(res.headers.get("x-middleware-request-x-storefront-id")).toBe("9");
  }
});

it("only forwards published shopping events for the resolved store", async () => {
  const send = vi.fn(async () => Response.json({success:true}));
  vi.stubGlobal("fetch",send);
  function request(storefrontId:number, preview=false) {
    return new Request("http://shop.example.test/",{
      method:"POST", headers:{"x-storefront-id":"9",...(preview?{"x-storefront-preview":"fixture"}:{})},
      body:JSON.stringify({storefrontId, eventType:"visit"}),
    });
  }
  await analytics(request(9,true));
  await analytics(request(8));
  expect((await checkout(request(9,true))).status).toBe(400);
  expect((await checkout(request(8))).status).toBe(400);
  expect(send).not.toHaveBeenCalled();
  await analytics(request(9));
  expect((await checkout(request(9))).status).toBe(201);
  expect(send).toHaveBeenCalledTimes(2);
});
