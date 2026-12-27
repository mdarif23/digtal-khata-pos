import { afterEach, expect, it, vi } from "vitest";
import { downloadPreview } from "./download-preview";

afterEach(() => vi.unstubAllEnvs());

it("keeps the download preview disabled by default", () => {
  for (const flag of [undefined, "", "0", "true"]) {
    vi.stubEnv("EZPOS_D03_PREVIEW", flag);
    expect(downloadPreview("localhost:3001")).toBe(false);
  }
});

it("only accepts loopback hosts with the lab flag enabled", () => {
  vi.stubEnv("EZPOS_D03_PREVIEW", "1");
  for (const host of ["localhost", "127.0.0.1:3001", "[::1]:3001"]) {
    expect(downloadPreview(host)).toBe(true);
  }
  for (const host of [null, "", "localhost.example.org", "127.0.0.1@evil.test", "ezpos.com", "192.168.1.1"]) {
    expect(downloadPreview(host)).toBe(false);
  }
});
