import { afterEach, expect, it, vi } from "vitest";
import { sessionFor, track } from "../src/lib/analytics";

afterEach(() => vi.unstubAllGlobals());

it("keeps one session per store across reloads without sending customer or page data", async () => {
  const data = new Map<string,string>();
  vi.stubGlobal("window", { sessionStorage: {
    getItem: (key:string) => data.get(key),
    setItem: (key:string, value:string) => data.set(key,value),
  }});
  const send = vi.fn().mockResolvedValue({});
  vi.stubGlobal("fetch", send);
  const session = sessionFor(2);
  expect(session).toBeTruthy();
  expect(sessionFor(3)).not.toEqual(session);
  vi.resetModules();
  expect((await import("../src/lib/analytics")).sessionFor(2)).toBe(session);
  track(2,"visit");
  track(2,"product_view",45);
  track(2,"add_to_cart",45);
  track(2,"checkout_start");
  const events = send.mock.calls.map(([, init]) => JSON.parse(init.body));
  expect(new Set(events.map(e => e.eventId)).size).toBe(4);
  expect(new Set(events.map(e => e.visitorRef))).toEqual(new Set([session]));
  expect(events[2]).toEqual({storefrontId:2,visitorRef:session,eventType:"add_to_cart",productId:45,eventId:expect.any(String)});
});

it("continues with in-memory tracking when tab storage is unavailable", () => {
  vi.stubGlobal("window", { get sessionStorage() { throw new Error("storage disabled"); } });
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  expect(sessionFor(4)).toBeTruthy();
  expect(sessionFor(4)).toEqual(sessionFor(4));
  expect(() => track(4,"checkout_start")).not.toThrow();
});
