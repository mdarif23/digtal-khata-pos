import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// On the pinned Windows Electron build safeStorage can encrypt several
// seconds before Chromium saves the wrapped key. Never create the first
// device vault in that interval. Chromium owns this file. Only read it.
export async function waitForWindowsProfile(folder: string, timeoutMs = 20000, signal?: AbortSignal) {
  const deadline = performance.now() + timeoutMs;
  do {
    try {
      const state = JSON.parse(await readFile(join(folder, "Local State"), { encoding: "utf8", signal }));
      signal?.throwIfAborted();
      const key = state?.os_crypt?.encrypted_key;
      if (typeof key === "string" && key.trim().length > 0) return;
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error("Cannot verify protected storage.");
      }
    }
    if (performance.now() >= deadline) throw new Error("Protected storage is not ready.");
    await delay(200, undefined, { signal });
  } while (true);
}
