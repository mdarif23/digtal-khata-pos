import { createServer } from "node:net";

/** The paired-server drill recreates its stage databases. Never inherit an
 * arbitrary target or connection-string overrides from a development shell. */
export function topologyUrl(input: string, database: string) {
  const url = new URL(input);
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      !url.port || Number(url.port) < 1 || url.pathname !== "/ezpos_test" ||
      url.search || url.hash ||
      !["postgres", "ezpos_stage_cloud", "ezpos_stage_lan", "ezpos_stage_lan_b"].includes(database)) {
    throw new Error("Use a dedicated loopback ezpos_test cluster with an explicit port and no URL options.");
  }
  url.pathname = "/" + database;
  return url.href;
}

export async function requireFreePort(port: number) {
  await new Promise<void>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", () => reject(new Error(`Use a free lab port. Cannot bind ${port}.`)));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
  });
}
