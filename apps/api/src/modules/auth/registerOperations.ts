import { getAllowMultipleDrawerSessions } from "../posSettings/posSettings.service.js";
import { createHmac } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { env } from "../../config/env.js";
import { db, pool } from "../../db/schema/index.js";
import { hasPermission } from "../../middleware/permissions.js";
import { readBusinessActor } from "../../middleware/business.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { isApprovalRequired } from "../../services/managerApproval.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
} from "../../utils/handleError.js";
import { verifyDevice } from "./deviceSessions.js";
import { countFields, closingFields, registerCountStatus } from "./registerCounts.js";
import {
  addCashMovement,
  closeSession,
  getCurrentSession,
  listRegisters,
  lockRegisterIdentity,
  openSession,
  recordDueCollectionInTx,
} from "../cashRegisters/cashRegisters.service.js";
import { createCustomer } from "../customers/customers.service.js";
import { recordCustomerPayment } from "../dueManagement/dueManagement.service.js";
import { customerPaymentSchema } from "../dueManagement/dueManagement.schema.js";
import { publishRealtime } from "../realtime/realtime.service.js";

const id = z.number().int().positive().max(2147483647);
const key = z.uuid();
const cash = z.number().min(0).max(99999999.99).multipleOf(0.01);
const amount = cash.positive();
const allocation = z
  .object({
    saleId: id,
    balance: amount,
    amount: amount.max(10000000),
  })
  .strict();
const input = z.union([
  z.object({ action: z.literal("status") }).strict(),
  z
    .object({
      action: z.literal("invoices"),
      query: z.string().trim().min(2).max(90),
    })
    .strict(),
  z.object({ action: z.literal("recover"), key }).strict(),
  z
    .object({ action: z.literal("open"), key, drawer: id, amount: cash, ...countFields })
    .strict(),
  z
    .object({ action: z.literal("close"), key, shiftId: id, amount: cash, ...closingFields })
    .strict(),
  z
    .object({
      action: z.enum(["cash_in", "cash_out"]),
      key,
      shiftId: id,
      amount,
      note: z.string().trim().min(1).max(200),
    })
    .strict(),
  z
    .object({
      action: z.literal("customer"),
      key,
      shiftId: id,
      name: z.string().trim().min(1).max(120),
      phone: z
        .string()
        .trim()
        .regex(/^\+?\d{7,18}$/),
    })
    .strict(),
  z
    .object({
      action: z.literal("collect"),
      key,
      shiftId: id,
      // Preserve the field order used to digest existing single-invoice requests.
      saleId: id,
      customerId: id,
      balance: amount,
      amount: amount.max(10000000),
    })
    .strict(),
  z
    .object({
      action: z.literal("collect"),
      key,
      shiftId: id,
      customerId: id,
      amount: amount.max(10000000),
      allocations: z.array(allocation).min(2).max(25),
    })
    .strict(),
]);
const deny = () =>
  new ForbiddenError(
    "Verify this installation, original cashier and register permissions.",
  );
const conflict = () =>
  new ConflictError(
    "Refresh the original shift and check the operation receipt.",
  );
const digest = (v: unknown) =>
  createHmac("sha256", env.jwtSecret).update(JSON.stringify(v)).digest("hex");
const installed = async () =>
  !!(
    await pool.query("SELECT to_regclass('native_register_operations') AS name")
  ).rows[0].name;
export async function registerEnabled() {
  return (
    !env.syncEnabled &&
    (env.nativeCash || env.nativeCustomers || env.nativeCollections) &&
    (await installed())
  );
}

export async function registerAccess(
  header: string | undefined,
  trade = false,
) {
  const s = await verifyDevice(header);
  if (
    !s.terminalId ||
    env.syncEnabled ||
    !(
      (s.platform === "windows" && env.windowsPilot) ||
      (s.platform === "android" && env.androidReads && env.androidCheckout)
    ) ||
    s.accessMode !== "full" ||
    (!trade && !(await installed()))
  )
    throw deny();
  const { businessId: b, locationId: l, terminalId: t, userId: u } = s;
  const actor = await readBusinessActor(b, u);
  if (
    !actor ||
    actor.status !== "active" ||
    actor.subscriptionAccess.accessMode !== "full"
  )
    throw deny();
  const can = (permission: string) =>
    hasPermission(actor.membership.permissions, permission);
  if (!can("cash_register.view") || !can("pos.view")) throw deny();
  const owner = digest([
    s.destination,
    s.platform,
    s.installationId,
    b,
    l,
    t,
    u,
  ]);
  const active = env.nativeCash || env.nativeCustomers || env.nativeCollections;
  return {
    b,
    l,
    t,
    u,
    owner,
    active,
    can,
    platform: s.platform,
    role: actor.membership.roleSlug,
    rights: {
      open: active && can("cash_register.open"),
      close: active && can("cash_register.close"),
      cash: env.nativeCash && can("cash_movement.create"),
      customer:
        env.nativeCustomers && can("customers.create") && can("customers.view"),
      collect:
        env.nativeCollections &&
        can("customers.view") &&
        can("customers.view_ledger") &&
        can("customers.edit"),
    },
  };
}
type Actor = Awaited<ReturnType<typeof registerAccess>>;
export async function ownShift(tx: Tx, { b, l, t, u }: Actor, shiftId: number) {
  const row =
    await tx.execute(sql`SELECT FROM register_sessions r JOIN registers d ON d.id=r.register_id
   WHERE r.business_id=${b} AND d.business_id=${b} AND d.location_id=${l} AND r.terminal_id=${t}
    AND r.user_id=${u} AND r.id=${shiftId} AND r.status='open' FOR UPDATE OF r`);
  if (!row.rowCount) throw conflict();
}
export async function registerOperation(
  header: string | undefined,
  body: unknown,
) {
  const actor = await registerAccess(header),
    { b, l, t, u, owner, rights } = actor;
  const cmd = input.parse(body);
  if (cmd.action === "status" || cmd.action === "invoices") {
    if (!actor.active) throw deny();
    const shift = await getCurrentSession(b, u, { terminalId: t, includeCloseWindow: true });
    if (shift && (shift.locationId !== l || shift.terminalId !== t))
      throw conflict();
    if (cmd.action === "status") {
      const drawers =
        shift || !rights.open
          ? []
          : (await listRegisters(b, l))
              .filter((d) => d.status === "active" && !d.openSession)
              .map(({ id, name }) => ({ id, name }));
      const approval =
        rights.cash &&
        (await db.transaction((tx) =>
          isApprovalRequired(b, "cash_movement", tx),
        ));
      return {
        shift,
        drawers,
        ...await registerCountStatus(b, shift?.id),
        rights: {
          ...rights,
          cash: rights.cash && !approval,
          collectBatch: rights.collect,
        },
        approval,
      };
    }
    if (!rights.collect || !shift) throw deny();
    const text = cmd.query.replace(/[\\%_]/g, "\\$&");
    return (
      await pool.query(
        `SELECT s.id AS "saleId",c.id AS "customerId",s.invoice_number AS invoice,c.name,right(c.phone,4) AS suffix,
    s.due_amount::float8 AS balance FROM sales s JOIN customers c ON c.business_id=s.business_id AND c.id=s.customer_id
    WHERE s.business_id=$1 AND s.location_id=$2 AND s.status='completed' AND s.due_amount>0
      AND (s.invoice_number ILIKE $3 OR c.name ILIKE $3 OR c.phone ILIKE $3) ORDER BY s.id DESC LIMIT 25`,
        [b, l, "%" + text + "%"],
      )
    ).rows;
  }
  const hash = digest(cmd);
  const result = await db.transaction(async (tx) => {
    // Checking an uncertain operation takes the same lock as committing it.
    // A negative answer fences even a first request still in transit.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${cmd.key},111))`,
    );
    const {
      rows: [prior],
    } = await tx.execute(
      sql`SELECT owner_hash,request_hash,receipt FROM native_register_operations WHERE op=${cmd.key}`,
    );
    if (prior) {
      if (
        prior.owner_hash !== owner ||
        (cmd.action !== "recover" && prior.request_hash !== hash)
      )
        throw conflict();
      return { value: prior.receipt, created: false };
    }
    const action = cmd.action === "recover" ? "cancelled" : cmd.action;
    let shiftId = "shiftId" in cmd ? cmd.shiftId : null;
    let details: Record<string, unknown> = {};
    if (cmd.action === "open") {
      if (!rights.open) throw deny();
      const shift = await openSession(
        b,
        u,
        l,
        cmd.drawer,
        cmd.amount,
        t,
        await getAllowMultipleDrawerSessions(b),
        { parent: tx, requestId: cmd.key, openingDenominations: cmd.denominations ?? null },
      );
      shiftId = shift.id;
      details = { amount: cmd.amount };
    } else if (cmd.action !== "recover") {
      // ownShift locks the session before the nested register transaction.
      await lockRegisterIdentity(tx);
      await ownShift(tx, actor, cmd.shiftId);
      const options = {
        parent: tx,
        allowedLocationIds: [l],
        requestId: cmd.key,
      };
      if (cmd.action === "close") {
        if (!rights.close) throw deny();
        const closed = await closeSession(
          b,
          u,
          false,
          cmd.shiftId,
          cmd.amount,
          cmd.notes,
          { ...options, countRequestId: cmd.key, countedDenominations: cmd.denominations ?? null,
            nativeCloseWindow: cmd.closeWindow ?? null },
        );
        details = {
          amount: cmd.amount,
          expected: closed.expectedCash,
          difference: closed.difference,
        };
      } else if (cmd.action === "customer") {
        if (!rights.customer) throw deny();
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${b + ":" + cmd.phone},112))`,
        );
        if (
          (
            await tx.execute(
              sql`SELECT FROM customers WHERE business_id=${b} AND phone=${cmd.phone}`,
            )
          ).rowCount
        )
          throw new ConflictError(
            "Check the existing customer before creating another record.",
          );
        const customer = await createCustomer(
          b,
          cmd.name,
          cmd.phone,
          "",
          null,
          null,
          u,
          t,
          tx,
        );
        details = { customerId: customer.id };
      } else if (cmd.action === "collect") {
        if (!rights.collect) throw deny();
        const batch = "allocations" in cmd;
        const lines = batch ? cmd.allocations : [cmd];
        const cents = (n: number) => Math.round(n * 100);
        if (
          new Set(lines.map((line) => line.saleId)).size !== lines.length ||
          lines.some((line, index) =>
            index === lines.length - 1
              ? line.amount > line.balance
              : line.amount !== line.balance,
          ) ||
          lines.reduce((sum, line) => sum + cents(line.amount), 0) !==
            cents(cmd.amount)
        )
          throw new BadRequestError(
            "Review the invoices and exact cash total.",
          );

        // Lock all invoices in a stable order before any ledger write. An
        // invoice changed on another till invalidates the entire collection.
        for (const line of [...lines].sort((a, b) => a.saleId - b.saleId)) {
          const {
            rows: [sale],
          } = await tx.execute(sql`SELECT due_amount FROM sales
            WHERE business_id=${b} AND location_id=${l} AND customer_id=${cmd.customerId}
            AND id=${line.saleId} AND status='completed' FOR UPDATE`);
          if (!sale || Number(sale.due_amount) !== line.balance)
            throw new ConflictError(
              "Invoice changed. Review the outstanding balance.",
            );
        }
        const allocations = [];
        for (const line of lines) {
          const payload = customerPaymentSchema.parse({
            saleId: line.saleId,
            amount: line.amount,
            tendered: line.amount,
            paymentMethod: "cash",
            // Each payment has its own key, with the outer operation and all
            // receipts committed in this transaction. Keep legacy keys intact.
            idempotencyKey: batch ? cmd.key + ":" + line.saleId : cmd.key,
          });
          const payment = await recordCustomerPayment(b, payload, u, [l], tx);
          if (
            cents(payment.outstandingAfter) !==
            cents(line.balance) - cents(line.amount)
          )
            throw conflict();
          // A parent transaction owns drawer attribution for each payment.
          await recordDueCollectionInTx(
            tx,
            b,
            u,
            l,
            line.amount,
            payment.paymentId,
            t,
          );
          const posted = await tx.execute(sql`SELECT FROM register_transactions
            WHERE business_id=${b} AND session_id=${cmd.shiftId} AND user_id=${u}
            AND reference_type='sale_payment' AND reference_id=${payment.paymentId}
            AND amount=${line.amount}`);
          if (posted.rowCount !== 1) throw conflict();
          const leg = {
            paymentId: payment.paymentId,
            invoice: payment.invoiceNumber,
            amount: line.amount,
            remaining: payment.outstandingAfter,
          };
          if (batch) allocations.push({ saleId: line.saleId, ...leg });
          else details = leg;
        }
        if (batch) details = { amount: cmd.amount, allocations };
      } else {
        if (!rights.cash) throw deny();
        await addCashMovement(
          b,
          u,
          false,
          cmd.shiftId,
          cmd.action,
          cmd.amount,
          cmd.note,
          { ...options, operationId: cmd.key },
        );
        details = { amount: cmd.amount };
      }
    }
    const receipt = { key: cmd.key, action, shiftId, ...details };
    await tx.execute(sql`INSERT INTO native_register_operations(op,owner_hash,business_id,location_id,terminal_id,user_id,shift_id,action,request_hash,receipt)
    VALUES(${cmd.key},${owner},${b},${l},${t},${u},${shiftId},${action},${hash},${JSON.stringify(receipt)}::jsonb)`);
    await recordAuditInTx(tx, {
      businessId: b,
      locationId: l,
      actorUserId: u,
      action: "register.native_" + action,
      entityType: "register_session",
      entityId: shiftId,
      requestId: cmd.key,
      metadata: { terminalId: t, ...receipt },
    });
    return { value: receipt, created: true };
  });
  // Readers must see the receipt and its ledger effects together on refresh.
  if (result.created && cmd.action !== "recover") {
    if (cmd.action === "customer" || cmd.action === "collect")
      publishRealtime(b, null, { kind: "customer.changed", locationId: null });
    if (cmd.action !== "customer")
      publishRealtime(b, l, { kind: "register.changed", locationId: l });
  }
  return result.value;
}
