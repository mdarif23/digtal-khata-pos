import { http, HttpResponse } from "msw";
import { useHardwareStore } from "../hardware/deviceManager";
import { createDrawerCommandApi } from "../features/hardware/terminals.api";
import { afterEach, expect, it, vi } from "vitest";
import { useSessionStore } from "../auth/sessionStore.js";
import { persistTerminalBinding } from "../auth/terminalBinding.js";
import { server } from "../test/msw/server.js";
import api, { bootstrapSession, clearSession, getAccessToken, getBoundTerminalId, refreshSessionContext, SessionPaused } from "./axios.js";

const { bindOfflineSession, startWatchers } = vi.hoisted(() => ({
  bindOfflineSession: vi.fn(),
  startWatchers: vi.fn(),
}));
vi.mock("../features/pos/offline/catalog.js", () => ({ bindOfflineSession }));
vi.mock("../features/pos/offline/offlineStore.js", () => ({
  useOfflineStore: { getState: () => ({ startWatchers }) },
}));
vi.mock("../features/pos/stores/useCartStore.js", () => ({ restorePersistedCart: async () => undefined }));

afterEach(() => {
  clearSession();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each([true, false])("rechecks drawer consent on a 401 retry (revoked %s)", async revoked => {
  let rotations = 0;
  const requests: string[] = [];
  persistTerminalBinding(7, 8, 10);
  server.use(
    http.post("*/api/auth/refresh", () => {
      if (++rotations === 2 && revoked) useHardwareStore.getState().setAutoDrawerKick(false);
      return HttpResponse.json({ accessToken: "token-" + rotations });
    }),
    http.get("*/api/auth/me", () => HttpResponse.json({ user: { id: 7 }, businesses: [{ businessId: 8 }] })),
    http.get("*/api/accessible-locations", () => HttpResponse.json({data:[{ id:9, isDefault:true }]})),
    http.post("*/api/hardware/commands", async ({request}) => {
      requests.push(await request.text());
      return HttpResponse.json({ data: { id: 3 } }, { status: requests.length === 1 ? 401 : 201 });
    }),
    http.all("*", () => HttpResponse.error()),
  );
  await bootstrapSession();
  useHardwareStore.getState().setAutoDrawerKick(true);
  const result = createDrawerCommandApi(10, 42, undefined, "same-request");
  if (revoked) {
    await expect(result).rejects.toMatchObject({ code: "ERR_CANCELED" });
    expect(requests).toHaveLength(1);
  } else {
    await expect(result).resolves.toMatchObject({id:3});
    expect(requests).toEqual([requests[0], requests[0]]);
  }
  expect(rotations).toBe(2);
});

for (const path of ["/hardware/commands", "/hardware/print"]) {
  it.each(["location", "terminal", "unchanged"])(
    `guards ${path} on a 401 refresh with %s register context`,
    async change => {
      let rotations = 0;
      const submissions: string[] = [];
      persistTerminalBinding(7, 8, 10);
      server.use(
        http.post("*/api/auth/refresh", () => {
          rotations++;
          if (rotations === 2 && change === "terminal") persistTerminalBinding(7, 8, 11);
          return HttpResponse.json({ accessToken: "token-" + rotations });
        }),
        http.get("*/api/auth/me", () => HttpResponse.json({ user: { id: 7 }, businesses: [{ businessId: 8 }] })),
        http.get("*/api/accessible-locations", () => HttpResponse.json({
          data: [{ id: rotations === 2 && change === "location" ? 12 : 9, isDefault: true }],
        })),
        http.post("*/api" + path, async ({ request }) => {
          submissions.push(await request.text());
          return HttpResponse.json({}, { status: submissions.length === 1 ? 401 : 201 });
        }),
        http.all("*", () => HttpResponse.error()),
      );
      await bootstrapSession();
      const body = { requestId: "same-request", terminalId: 10 };
      const result = api.post(path, body);
      if (change === "unchanged") {
        await expect(result).resolves.toMatchObject({ status: 201 });
        expect(submissions).toEqual([JSON.stringify(body), JSON.stringify(body)]);
      } else {
        await expect(result).rejects.toMatchObject({ code: "ERR_CANCELED" });
        expect(submissions).toEqual([JSON.stringify(body)]);
      }
      expect(rotations).toBe(2);
    },
  );
}

it.each(["refresh", "profile", "locations"])("recovers from a transient %s outage without signing out", async failed => {
  let down = true;
  let refreshes = 0;
  const reply = (stage: string, payload: object) => down && stage === failed
    ? HttpResponse.json({ code: "DATABASE_UNAVAILABLE" }, { status: 503 })
    : HttpResponse.json(payload);
  server.use(
    http.post("*/api/auth/refresh", () => {
      refreshes++;
      return reply("refresh", { accessToken: "valid" });
    }),
    http.get("*/api/auth/me", () => reply("profile", { user: { id: 7 }, businesses: [{ businessId: 8 }] })),
    http.get("*/api/accessible-locations", () => reply("locations", { data: [{ id: 9, isDefault: true }] })),
  );
  const first = bootstrapSession();
  expect(bootstrapSession()).toBe(first);
  await expect(first).rejects.toBeInstanceOf(SessionPaused);
  expect(getAccessToken()).toBeNull();
  expect(startWatchers).not.toHaveBeenCalled();
  down = false;
  await bootstrapSession();
  expect(refreshes).toBe(2);
  expect(getAccessToken()).toBe("valid");
  expect(useSessionStore.getState().activeLocationId).toBe(9);
});

it("shares a role refresh until the new location context is ready", async () => {
  let rotations = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const locations = vi.fn(async () => {
    if (rotations > 1) await gate;
    return HttpResponse.json({ data: [{ id: rotations, isDefault: true }] });
  });
  server.use(
    http.post("*/api/auth/refresh", () => HttpResponse.json({ accessToken: String(++rotations) })),
    http.get("*/api/auth/me", () => HttpResponse.json({ user: { id: 7 }, businesses: [{ businessId: 8 }] })),
    http.get("*/api/accessible-locations", locations),
  );
  await bootstrapSession();
  const first = refreshSessionContext();
  await vi.waitFor(() => expect(locations).toHaveBeenCalledTimes(2));
  const read = bootstrapSession().then(() => useSessionStore.getState().activeLocationId);
  const other = refreshSessionContext();
  await Promise.resolve();
  release();
  await Promise.all([first, other]);
  expect(await read).toBe(2);
  expect(rotations).toBe(2);
});

it("does not deadlock on a location authorization failure during bootstrap", async () => {
  const refresh = vi.fn(() => HttpResponse.json({ accessToken: "token" }));
  server.use(
    http.post("*/api/auth/refresh", refresh),
    http.get("*/api/auth/me", () => HttpResponse.json({ user: { id: 7 }, businesses: [{ businessId: 8 }] })),
    http.get("*/api/accessible-locations", () => HttpResponse.json({}, { status: 401 })),
  );
  await expect(bootstrapSession()).rejects.toThrow("session_redirect: locations_unauthorized");
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(getAccessToken()).toBeNull();
});

it("restores the offline register and reauthenticates on reconnect before syncing", async () => {
  const network = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  localStorage.setItem("ezpos-offline-session", JSON.stringify({
    savedAt: new Date().toISOString(), user: { id: 7 }, businessId: 8,
    businessMode: "physical_only", locations: [], activeLocationId: 9,
    permissions: ["pos.view"], roleSlug: "cashier", roleName: "Cashier",
  }));
  persistTerminalBinding(7, 8, 10);
  await bootstrapSession();
  expect(bindOfflineSession).toHaveBeenCalledWith(7, 8);
  expect(startWatchers).toHaveBeenCalledOnce();
  expect(useSessionStore.getState()).toMatchObject({ businessId: 8, activeLocationId: 9 });
  expect(getBoundTerminalId()).toBe(10);
  expect(getAccessToken()).toBeNull();

  server.use(http.post("*/api/auth/refresh", () => HttpResponse.json({}, { status: 503 })));
  network.mockReturnValue(true);
  await expect(bootstrapSession()).rejects.toThrow("The server is still unavailable");
  expect(useSessionStore.getState().businessId).toBe(8);
  expect(getAccessToken()).toBeNull();

  server.use(
    http.post("*/api/auth/refresh", () => HttpResponse.json({ accessToken: "renewed-token" })),
    http.get("*/api/auth/me", () => HttpResponse.json({ user: { id: 7 }, businesses: [{ businessId: 8 }] })),
    http.get("*/api/accessible-locations", () => HttpResponse.json({ data: [{ id: 9, isDefault: true }] })),
  );
  await bootstrapSession();
  expect(getAccessToken()).toBe("renewed-token");
  expect(getBoundTerminalId()).toBe(10);
});
