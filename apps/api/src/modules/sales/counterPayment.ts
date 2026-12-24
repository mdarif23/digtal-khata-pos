import { isDeepStrictEqual } from "node:util";
import type { Request } from "express";
import type { z } from "zod";
import { saleInputV1 } from "@ezpos/contracts";
import { sql } from "drizzle-orm";
import { pool } from "../../db/schema/index.js";
import { items, receiver, stale } from "./counterReceiver.js";
import { createSale } from "./sales.service.js";

// Use the normal Windows SQLite checkout and /sales replay path. Only the
// receiving installation can convert a reviewed revision into a paid basket.
export async function pay(req: Request, input: z.infer<typeof saleInputV1>) {
  const { b, l, t, u, owner } = receiver(req),
    key = input.idempotencyKey!;
  const {
    rows: [r],
  } = await pool.query(
    "SELECT * FROM counter_baskets WHERE payment_key=$1 AND receiver=$2",
    [key, owner],
  );
  if (!r || r.shift_id !== Number(req.get("X-Register-Session-Id")))
    throw stale();
  const { total, saleDate, lines } = r.review;
  const cash = input.payments[0]?.tendered;
  if (typeof cash !== "number" || cash < total) throw stale();
  const sale = saleInputV1.parse({
    idempotencyKey: key,
    saleDate,
    items: items(r.lines).map((i) => ({ ...i, unitPrice: 0, discount: null })),
    customerId: null,
    discount: null,
    vatPercent: 0,
    reviewedTotal: total,
    payments: [{ method: "cash", amount: total, tendered: cash }],
  });
  if (!isDeepStrictEqual(sale, input)) throw stale();
  return createSale(b, l, u, sale, t, {
    desktopShift: r.shift_id,
    androidQuote: { lines, expiresAt: Date.parse(saleDate) + 300000 },
    counterBasket: async (tx, saleId) => {
      const changed =
        await tx.execute(sql`UPDATE counter_baskets SET state='paid',sale_id=${saleId},revision=revision+1
      WHERE payment_key=${key} AND receiver=${owner} AND revision=${r.revision} AND state='claimed' AND expires_at>clock_timestamp()`);
      if (!changed.rowCount) throw stale();
    },
  });
}
