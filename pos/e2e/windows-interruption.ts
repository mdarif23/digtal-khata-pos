import type { ElectronApplication } from "@playwright/test";

// Playwright's child can be a launcher. Interrupt the disposable main
// process from within it, without retaining or polling a reusable host PID.
export async function interruptRegister(app: ElectronApplication) {
  await Promise.all([
    app.waitForEvent("close", { timeout: 10000 }),
    app.evaluate(() => {
      setTimeout(() => process.kill(process.pid, "SIGKILL"), 100);
    }),
  ]);
}
