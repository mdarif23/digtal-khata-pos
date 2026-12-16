import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Request } from "express";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { saleInputV1 } from "@ezpos/contracts";
import { env } from "../../config/env.js";
import { db, pool } from "../../db/schema/index.js";
import type { Tx } from "../../services/audit.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
} from "../../utils/handleError.js";
import { quoteSaleTotals, createSale } from "../sales/sales.service.js";
import { binding, till } from "./androidCheckout.js";

const uuid = z.uuid(),
  positive = z.number().int().positive().max(2147483647);
const line = z
  .object({
    variantId: positive,
    quantity: positive.max(99999),
    uomConversionId: positive.nullable(),
  })
  .strict();
type Item = z.infer<typeof line>;
type Line = Item & { label: string; factor: number };
const phoneInput = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("hold"),
      id: uuid,
      items: z.array(line).min(1).max(100),
    })
    .strict(),
  z
    .object({
      action: z.literal("pair"),
      code: z.string().regex(/^ezpos-scan-v1:[a-f0-9]{48}$/),
    })
    .strict(),
  z
    .object({
      action: z.literal("scan"),
      id: uuid,
      event: uuid,
      barcode: z.string().trim().min(1).max(120),
    })
    .strict(),
  z.object({ action: z.literal("disconnect"), id: uuid }).strict(),
]);
const change = z
  .object({
    action: z.enum(["claim", "review", "edit", "cancel"]),
    id: uuid,
    revision: positive,
  })
  .strict();
const command = z.union([
  change,
  z.object({ action: z.enum(["list", "invite"]) }).strict(),
]);
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const stale = () =>
  new ConflictError("Basket changed or expired. Refresh this counter.");
const denied = () =>
  new ForbiddenError("Verify the original till, operator and branch.");
const enabled = (kind: string) =>
  kind === "held" ? env.androidHandoff : env.androidScanner;
async function installed() {
  return !!(await pool.query("SELECT to_regclass('counter_baskets') AS name"))
    .rows[0].name;
}
export async function features() {
  const available =
    (env.androidHandoff || env.androidScanner) && (await installed());
  return {
    handoff: available && env.androidHandoff,
    scanner: available && env.androidScanner,
  };
}
function items(lines: Line[]) {
  return lines.map(({ variantId, quantity, uomConversionId }) => ({
    variantId,
    quantity,
    uomConversionId,
  }));
}
async function catalog(tx: Tx, b: number, input: Item[]): Promise<Line[]> {
  const ids = [...new Set(input.map((i) => i.variantId))];
  if (
    new Set(input.map((i) => i.variantId + ":" + i.uomConversionId)).size !==
    input.length
  )
    throw stale();
  const variants =
    await tx.execute(sql`SELECT v.id,p.name,v.sku,coalesce(u.abbreviation,'pc') AS unit,
  (SELECT jsonb_agg(jsonb_build_object('id',c.id,'unit',x.abbreviation,'factor',c.conversion_factor))
   FROM product_unit_conversions c JOIN units x ON x.id=c.unit_id AND x.business_id=p.business_id
   WHERE c.business_id=p.business_id AND c.product_id=p.id AND (c.variant_id IS NULL OR c.variant_id=v.id)
    AND c.status='active' AND c.is_sale_enabled AND c.conversion_factor>=1 AND c.conversion_factor=trunc(c.conversion_factor)) AS packs
  FROM product_variants v JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
  LEFT JOIN units u ON u.id=p.unit_id AND u.business_id=p.business_id
  WHERE v.business_id=${b} AND v.id=ANY(${sql.param(ids)}::int[]) AND p.status='active' AND v.status='active'
   AND coalesce(p.tracking_type,'none')='none' AND NOT coalesce(v.sold_by_weight,false)`);
  return input.map((i) => {
    const v = variants.rows.find((v) => v.id === i.variantId);
    if (!v) throw new BadRequestError("Verify an active untracked product.");
    const pack = (
      v.packs as { id: number; unit: string; factor: number }[] | null
    )?.find((p) => p.id === i.uomConversionId);
    if (i.uomConversionId !== null && !pack) throw stale();
    return {
      ...i,
      label:
        v.name + " · " + (v.sku || "#" + v.id) + " / " + (pack?.unit ?? v.unit),
      factor: Number(pack?.factor ?? 1),
    };
  });
}

export async function mobile(header: string | undefined, body: unknown) {
  const s = await till(header, "pos.create_sale", "products.view");
  const { businessId: b, locationId: l, terminalId: t, userId: u } = s,
    source = hash(binding(s)),
    cmd = phoneInput.parse(body);
  // A paused integration can still acknowledge previously recorded requests
  // and disconnect. It must not accept a new basket or barcode.
  if (!(await installed())) throw denied();
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${"phone:" + s.installationId},104))`,
    );
    if (cmd.action === "hold") {
      const {
        rows: [old],
      } = await tx.execute(
        sql`SELECT source,lines,kind FROM counter_baskets WHERE id=${cmd.id}`,
      );
      if (old) {
        if (
          old.kind !== "held" ||
          old.source !== source ||
          !isDeepStrictEqual(items(old.lines as Line[]), cmd.items)
        )
          throw stale();
      } else {
        if (!env.androidHandoff) throw denied();
        const lines = await catalog(tx, b, cmd.items);
        await tx.execute(sql`INSERT INTO counter_baskets(id,business_id,location_id,kind,state,source,source_terminal,source_user,lines)
     VALUES(${cmd.id},${b},${l},'held','waiting',${source},${t},${u},${JSON.stringify(lines)}::jsonb)`);
      }
      return { id: cmd.id, accepted: true };
    }
    if (cmd.action === "pair") {
      if (!env.androidScanner) throw denied();
      const {
        rows: [r],
      } =
        await tx.execute(sql`SELECT c.id,c.receiver_terminal,c.source FROM counter_baskets c
    JOIN register_sessions rs ON rs.id=c.shift_id AND rs.status='open'
    WHERE c.pair_digest=${hash(cmd.code)} AND c.business_id=${b} AND c.location_id=${l}
      AND c.kind='scanner' AND c.state='claimed' AND c.pair_until>clock_timestamp()
      AND NOT c.disconnected AND c.expires_at>clock_timestamp() FOR UPDATE OF c`);
      if (!r || (r.source && r.source !== source)) throw stale();
      const busy =
        await tx.execute(sql`SELECT FROM counter_baskets WHERE kind='scanner' AND state='claimed'
      AND source_terminal=${t} AND NOT disconnected AND expires_at>now() AND id<>${r.id}`);
      if (busy.rowCount)
        throw new ConflictError("Disconnect the original scanner first.");
      if (!r.source)
        await tx.execute(
          sql`UPDATE counter_baskets SET source=${source},source_terminal=${t},source_user=${u},revision=revision+1 WHERE id=${r.id}`,
        );
      return { id: r.id, terminal: r.receiver_terminal };
    }
    const {
      rows: [r],
    } =
      await tx.execute(sql`SELECT *,expires_at>clock_timestamp() AS live FROM counter_baskets
   WHERE id=${cmd.id} AND business_id=${b} AND location_id=${l} AND source=${source} AND kind='scanner' FOR UPDATE`);
    if (!r) throw denied();
    if (cmd.action === "disconnect") {
      if (!r.disconnected)
        await tx.execute(
          sql`UPDATE counter_baskets SET disconnected=true,revision=revision+CASE WHEN review IS NULL THEN 1 ELSE 0 END WHERE id=${cmd.id}`,
        );
      return { id: cmd.id, disconnected: true };
    }
    const {
      rows: [prior],
    } = await tx.execute(
      sql`SELECT * FROM counter_scans WHERE event=${cmd.event}`,
    );
    if (prior) {
      if (
        prior.source !== source ||
        prior.basket !== cmd.id ||
        prior.barcode !== cmd.barcode
      )
        throw stale();
      return prior.ack;
    }
    if (!env.androidScanner) throw denied();
    if (!r.live || r.disconnected || r.state !== "claimed" || r.review)
      throw stale();
    const active =
      await tx.execute(sql`SELECT FROM register_sessions rs JOIN pos_terminals pt ON pt.id=rs.terminal_id
    WHERE rs.id=${r.shift_id} AND rs.status='open' AND pt.status='active' AND pt.station_expires_at>now() FOR SHARE OF rs`);
    if (!active.rowCount) throw stale();
    const match = await tx.execute(
      sql`SELECT id FROM product_variants WHERE business_id=${b} AND barcode=${cmd.barcode} AND status='active' LIMIT 2`,
    );
    if (match.rowCount !== 1)
      throw new BadRequestError("Check the barcode at the counter.");
    const variantId = Number(match.rows[0]!.id);
    const [unit] = await catalog(tx, b, [
      { variantId, quantity: 1, uomConversionId: null },
    ]);
    const lines = r.lines as Line[],
      found = lines.find((i) => i.variantId === variantId);
    if (found) found.quantity++;
    else lines.push(unit!);
    if (lines.length > 100 || lines.some((i) => i.quantity > 99999))
      throw stale();
    const ack = {
      event: cmd.event,
      id: cmd.id,
      revision: Number(r.revision) + 1,
      label: unit!.label,
      quantity: found?.quantity ?? 1,
    };
    await tx.execute(
      sql`UPDATE counter_baskets SET lines=${JSON.stringify(lines)}::jsonb,revision=revision+1 WHERE id=${cmd.id}`,
    );
    await tx.execute(
      sql`INSERT INTO counter_scans(event,basket,source,barcode,ack) VALUES(${cmd.event},${cmd.id},${source},${cmd.barcode},${JSON.stringify(ack)}::jsonb)`,
    );
    return ack;
  });
}

function receiver(req: Request) {
  if (
    !req.desktop ||
    !req.user ||
    !req.membership ||
    !req.location ||
    req.subscriptionAccess?.accessMode !== "full" ||
    ![
      "pos.view",
      "pos.create_sale",
      "products.view",
      "cash_register.view",
    ].every((p) => callerHasPermission(req, p))
  )
    throw denied();
  const b = req.membership.businessId,
    l = req.location.locationId,
    t = req.desktop.terminalId,
    u = req.user.id;
  return {
    b,
    l,
    t,
    u,
    owner: hash(JSON.stringify([b, l, t, u, req.desktop.station])),
  };
}
export async function counter(req: Request) {
  const { b, l, t, u, owner } = receiver(req),
    cmd = command.parse(req.body),
    flags = await features();
  if (!flags.handoff && !flags.scanner) throw denied();
  if (cmd.action === "list") {
    const { rows } = await pool.query(
      `SELECT id,kind,state,revision,lines,source_terminal AS phone,disconnected,expires_at AS expires,
    review->'total' AS total FROM counter_baskets WHERE business_id=$1 AND location_id=$2 AND expires_at>now()
    AND (state='waiting' OR (state='claimed' AND receiver=$3)) ORDER BY created_at DESC`,
      [b, l, owner],
    );
    return rows.filter((r) => enabled(r.kind));
  }
  if (cmd.action === "invite" || cmd.action === "claim") {
    return db.transaction(async (tx) => {
      const {
        rows: [rs],
      } =
        await tx.execute(sql`SELECT id FROM register_sessions WHERE business_id=${b} AND terminal_id=${t}
      AND user_id=${u} AND status='open' FOR UPDATE`);
      if (!rs) throw new ConflictError("Open the shift on this counter first.");
      if (cmd.action === "invite") {
        if (!flags.scanner) throw denied();
        const id = randomUUID(),
          code = "ezpos-scan-v1:" + randomBytes(24).toString("hex");
        const busy =
          await tx.execute(sql`SELECT FROM counter_baskets WHERE receiver_terminal=${t} AND kind='scanner'
      AND state='claimed' AND expires_at>now() AND NOT disconnected`);
        if (busy.rowCount)
          throw new ConflictError(
            "Finish or cancel the current scanner basket.",
          );
        await tx.execute(sql`INSERT INTO counter_baskets(id,business_id,location_id,kind,state,receiver,receiver_terminal,receiver_user,shift_id,pair_digest,pair_until)
      VALUES(${id},${b},${l},'scanner','claimed',${owner},${t},${u},${rs.id},${hash(code)},now()+interval '2 minutes')`);
        return { id, code };
      }
      if (!flags.handoff || cmd.action !== "claim") throw denied();
      const r =
        await tx.execute(sql`UPDATE counter_baskets SET receiver=${owner},receiver_terminal=${t},receiver_user=${u},shift_id=${rs.id},
     state='claimed',revision=revision+1 WHERE id=${cmd.id} AND business_id=${b} AND location_id=${l} AND kind='held'
     AND state='waiting' AND revision=${cmd.revision} AND expires_at>clock_timestamp()`);
      if (!r.rowCount) throw stale();
      return { id: cmd.id, revision: cmd.revision + 1 };
    });
  }
  if (!("id" in cmd)) throw stale();
  if (cmd.action === "cancel" || cmd.action === "edit") {
    const result = await pool.query(
      `UPDATE counter_baskets SET review=NULL,payment_key=NULL,revision=revision+1,state=$4
    WHERE id=$1 AND receiver=$2 AND revision=$3 AND state='claimed' AND expires_at>now()`,
      [
        cmd.id,
        owner,
        cmd.revision,
        cmd.action === "edit" ? "claimed" : "cancelled",
      ],
    );
    if (!result.rowCount) throw stale();
    return { id: cmd.id };
  }
  const {
    rows: [r],
  } = await pool.query(
    `SELECT c.* FROM counter_baskets c JOIN register_sessions rs ON rs.id=c.shift_id AND rs.status='open'
  WHERE c.id=$1 AND c.receiver=$2 AND c.revision=$3 AND c.state='claimed' AND c.expires_at>now()`,
    [cmd.id, owner, cmd.revision],
  );
  if (!r || !enabled(r.kind) || !r.lines.length) throw stale();
  const order = items(r.lines);
  const fresh = await db.transaction((tx) => catalog(tx, b, order));
  if (fresh.some((v, n) => v.factor !== r.lines[n].factor)) throw stale();
  const quote = await quoteSaleTotals(
    b,
    l,
    { items: order, customerId: null, cartDiscount: null, vatPercent: 0 },
    false,
    undefined,
    true,
  );
  if (
    !quote.installedLines ||
    quote.finalTotal <= 0 ||
    quote.marginProtection.reviewKey
  )
    throw stale();
  const key = "counter-v1-" + randomUUID(),
    saleDate = new Date().toISOString();
  const review = {
    total: quote.finalTotal,
    saleDate,
    lines: quote.installedLines,
  };
  const result = await pool.query(
    `UPDATE counter_baskets SET revision=revision+1,review=$4,payment_key=$5,lines=$6
   WHERE id=$1 AND receiver=$2 AND revision=$3 AND state='claimed' AND expires_at>now()`,
    [cmd.id, owner, cmd.revision, review, key, JSON.stringify(fresh)],
  );
  if (!result.rowCount) throw stale();
  return {
    id: cmd.id,
    revision: cmd.revision + 1,
    lines: fresh,
    key,
    total: review.total,
    saleDate,
  };
}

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
