import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile, unlink, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GET } from "../releases/[platform]/[version]/[filename]/route";
import { Locale } from "@/components/locale";
import { downloadPage } from "@/lib/downloads";
import { proxy } from "@/proxy";
import DownloadPage from "./page";

const state = vi.hoisted(() => ({
  host: "ezpos.test",
  bangla: false,
  status: "anonymous",
  businesses: [] as { businessId: number }[],
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: state.host }) }));
vi.mock("@/lib/language", () => ({ language: async () => state.bangla }));
vi.mock("@/components/providers/auth-provider", () => ({ useAuth: () => state }));

const pins = {
  schema: 1,
  siteOrigin: "https://ezpos.test",
  posOrigin: "https://app.ezpos.test",
  apiOrigin: "https://api.ezpos.test",
  windows: { version: "1.2.3", bytes: 110000000, sha256: "ab".repeat(32) },
  android: { version: "2.0.0", bytes: 33000000, sha256: "cf".repeat(32) },
};

beforeEach(() => {
  Object.assign(state, { host: "ezpos.test", bangla: false, status: "anonymous", businesses: [] });
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", pins.siteOrigin);
  vi.stubEnv("NEXT_PUBLIC_POS_URL", pins.posOrigin);
  vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", pins.apiOrigin);
  vi.stubEnv("EZPOS_D03_PREVIEW", "0");
  vi.stubEnv("EZPOS_PUBLIC_DOWNLOADS", "1");
  vi.stubEnv("EZPOS_DOWNLOAD_MANIFEST", JSON.stringify(pins));
  vi.stubEnv("EZPOS_DOWNLOAD_ORIGIN", "https://files.ezpos.test");
});
afterEach(() => vi.unstubAllEnvs());

it("serves only the approved version and digest from a private release directory", async () => {
  const dir = await mkdtemp(join(tmpdir(),"ezpos-release-"));
  const filename = "ezPos-2.0.0-arm64.apk";
  const path = join(dir,filename);
  const data = "inert test fixture";
  const call = (name = filename, method = "GET") => GET(new Request(pins.siteOrigin, {
    method, headers: {host:state.host}
  }), {params:Promise.resolve({platform:"android",version:"2.0.0",filename:name})});
  vi.stubEnv("EZPOS_RELEASE_DIR",dir);
  vi.stubEnv("EZPOS_DOWNLOAD_ORIGIN",pins.siteOrigin);
  vi.stubEnv("EZPOS_DOWNLOAD_MANIFEST",JSON.stringify({...pins,android:{...pins.android,
    bytes:data.length,sha256:createHash("sha256").update(data).digest("hex")}}));
  try {
    await writeFile(path,data);
    expect((await call("../"+filename)).status).toBe(404);
    expect((await call(filename,"HEAD")).status).toBe(200);
    expect(await (await call()).text()).toBe(data);
    vi.stubEnv("EZPOS_PUBLIC_DOWNLOADS","0");
    expect((await call()).status).toBe(404);
    vi.stubEnv("EZPOS_PUBLIC_DOWNLOADS","1");
    await writeFile(path,data.toUpperCase());
    expect((await call()).status).toBe(404);
  } finally {
    await unlink(path);
    await rmdir(dir);
  }
});

async function html() {
  return renderToStaticMarkup(<Locale.Provider value={state.bangla}>{await DownloadPage()}</Locale.Provider>);
}

it("requires explicit approval even with a complete manifest, before streaming", async () => {
  for (const value of [undefined, "", "0", "true"]) {
    vi.stubEnv("EZPOS_PUBLIC_DOWNLOADS", value);
    const response = proxy(new NextRequest("https://ezpos.test/download", { headers: { host: state.host } }));
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(downloadPage(state.host)).toBeNull();
    await expect(html()).rejects.toThrow("404");
  }
});

it("keeps local preview link-free and leaves browser registration and login available", async () => {
  state.host = "localhost:3001";
  vi.stubEnv("EZPOS_D03_PREVIEW", "1");
  const page = await html();
  expect(page).toContain("downloads are paused");
  expect(page).toContain('href="/sign-up"');
  expect(page).toContain('href="/sign-in"');
  expect(page).not.toContain("files.ezpos.test");
  expect(page).not.toContain(pins.windows.sha256);
});

it("rejects unapproved website requests and invalid release origins", () => {
  for (const host of [null, "localhost", "ezpos.test.evil.test", "ezpos.test:8080"]) {
    expect(downloadPage(host)).toBeNull();
  }
  for (const origin of [
    undefined, "http://files.ezpos.test", "https://localhost", "https://127.0.0.1", "https://files.lan",
    "https://files.ezpos.test@evil.test", "https://files.ezpos.test:8443", "https://files.ezpos.test/path",
    "https://files.ezpos.test#test", "https://files.ezpos.test?url=", "https://files.ezpos.test\\evil.test",
  ]) {
    vi.stubEnv("EZPOS_DOWNLOAD_ORIGIN", origin);
    expect(downloadPage(state.host)).toBeNull();
  }
});

it("withholds both downloads for incomplete, misdirected or invalid releases", () => {
  for (const invalid of [
    undefined, "", "{", "null", " ".repeat(4097),
    ...[
      { schema: 2 }, { siteOrigin: "https://other.test" }, { apiOrigin: "https://other.test" },
      { posOrigin: "http://localhost:5173" }, { android: undefined }, { windows: undefined },
      { windows: { ...pins.windows, version: "1.2.3-beta" } },
      { android: { ...pins.android, version: "../../bad" } },
      { windows: { ...pins.windows, sha256: "unverified" } },
      { android: { ...pins.android, bytes: 0 } },
      { android: { ...pins.android, url: "https://evil.test" } },
    ].map(change => JSON.stringify({ ...pins, ...change })),
  ]) {
    vi.stubEnv("EZPOS_DOWNLOAD_MANIFEST", invalid);
    expect(downloadPage(state.host)).toBeNull();
  }
});

it("builds immutable download paths, fingerprints and setup instructions in both languages", async () => {
  for (const bn of [false, true]) {
    state.bangla = bn;
    const page = await html();
    expect(page).toContain('href="https://files.ezpos.test/releases/windows/1.2.3/ezPos-1.2.3-x64.exe"');
    expect(page).toContain('href="https://files.ezpos.test/releases/android/2.0.0/ezPos-2.0.0-arm64.apk"');
    expect(page).toContain(pins.android.sha256);
    expect(page).toContain(pins.windows.sha256);
    expect(page).toContain(bn ? "অ্যাকাউন্ট খুলুন" : "Create your account");
    expect(page).toContain("Issue PC code");
    expect(page).toContain("Use assigned till");
  }
});

it("directs an authenticated customer to the correct business without guessing across shops", async () => {
  state.status = "authenticated";
  state.businesses = [{ businessId: 23 }];
  const single = await html();
  expect(single).toContain('href="https://app.ezpos.test/?business=23"');
  expect(single).not.toContain('href="/sign-up"');
  state.businesses.push({ businessId: 45 });
  const multiple = await html();
  expect(multiple).toContain('href="/dashboard"');
  expect(multiple).not.toContain("?business=");
});
