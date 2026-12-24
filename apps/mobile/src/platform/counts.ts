import type { DeviceSnapshot } from "@ezpos/pos-core";

export type Product = {
  id: number;
  name: string;
  sku: string | null;
  barcode: string | null;
  quantity: string | number;
  alert: number | null;
};
export type Count = {
  id: number;
  name: string;
  quantity: string;
  counted: string;
};
export interface Database {
  execSync(sql: string): void;
  runSync(sql: string, ...values: (string | number)[]): unknown;
  getAllSync<T>(sql: string, ...values: string[]): T[];
}

export function countScope(origin: string, s: DeviceSnapshot) {
  if (
    !origin ||
    !s.destination ||
    s.platform !== "android" ||
    s.terminalId !== null
  )
    throw Error("Invalid count scope");
  return JSON.stringify([
    origin,
    s.destination,
    s.installationId,
    s.userId,
    s.businessId,
    s.locationId,
  ]);
}

export function counts(db: Database, scope: string) {
  db.execSync(`CREATE TABLE IF NOT EXISTS draft_counts(
    scope TEXT NOT NULL, id INTEGER NOT NULL, name TEXT NOT NULL,
    quantity TEXT NOT NULL, counted TEXT NOT NULL, PRIMARY KEY(scope,id))`);
  return {
    list: () =>
      db.getAllSync<Count>(
        "SELECT id,name,quantity,counted FROM draft_counts WHERE scope=? ORDER BY name,id",
        scope,
      ),
    save(product: Product, input: string) {
      const value = input
        .trim()
        .replace(/[০-৯]/g, (c) => String("০১২৩৪৫৬৭৮৯".indexOf(c)));
      if (!/^\d{1,9}(\.\d{1,3})?$/.test(value))
        throw Error(
          "Enter a non-negative quantity with up to three decimal places.",
        );
      db.runSync(
        `INSERT INTO draft_counts(scope,id,name,quantity,counted) VALUES(?,?,?,?,?)
        ON CONFLICT(scope,id) DO UPDATE SET name=excluded.name,quantity=excluded.quantity,counted=excluded.counted`,
        scope,
        product.id,
        product.name,
        String(product.quantity),
        value,
      );
    },
    remove: (id: number) =>
      db.runSync("DELETE FROM draft_counts WHERE scope=? AND id=?", scope, id),
  };
}
