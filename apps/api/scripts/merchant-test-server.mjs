// Only used by apps/web-pos/playwright.merchant.config.ts. No scheduler or sync agent.
const db = new URL(process.env.DATABASE_URL);
if (
  process.env.NODE_ENV !== "test" ||
  db.pathname !== "/ezpos_test" ||
  db.hostname !== "127.0.0.1" ||
  db.search ||
  process.env.PAYMENT_PROVIDER !== "mock"
) {
  throw new Error("Local merchant qualification requires disposable PostgreSQL and mock payments.");
}
const { buildApp } = await import("../src/app.ts");
const { ensureRbacSeed } = await import("../src/rbac/seed.ts");
await ensureRbacSeed();
buildApp().listen(process.env.E2E_SECOND_API === "1" ? 3018 : process.env.E2E_SUSTAINED_SERVER === "1" ? 3014 : process.env.E2E_ISOLATED_PORTS === "1" ? 3015 : 3000, "localhost");
