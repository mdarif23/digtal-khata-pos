import { lockCounterMode } from "../businesses/checkoutAccess.js";
import { and, asc, desc, eq, getTableColumns, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { env } from "../../config/env.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { notifyRegisterDiscrepancy } from "../../services/notifications.js";
import { recordAuditInTx, recordAudit, type Tx as Transaction } from "../../services/audit.js";
import {
  consumeApprovalInTx,
  isApprovalRequired,
} from "../../services/managerApproval.js";
import { db } from "../../db/schema/index.js";
import { businesses } from "../../db/schema/businesses.js";
import { auditLog } from "../../db/schema/auditLog.js";
import { registerSessions } from "../../db/schema/registers.js";
import { registerTransactions } from "../../db/schema/registers.js";
import { registers } from "../../db/schema/registers.js";
import {
  registerDenominationConfigs,
  registerReconciliations,
  type DenominationCount,
} from "../../db/schema/registers.js";
import { locations } from "../../db/schema/locations.js";
import { users } from "../../db/schema/users.js";
import { posTerminals } from "../../db/schema/posTerminals.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../utils/handleError.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { assertLocationInScope } from "../../middleware/location.js";
import { getRegisterReconciliationPolicy, getRequireOpenDrawer } from "../posSettings/posSettings.service.js";
import type { RegisterReconciliationPolicy } from "../../db/schema/posSettings.js";
import { canonicalJsonStringify } from "../../utils/canonicalJson.js";

type Tx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

interface SessionAuditContext {
  actorRole?: string | null;
  requestId?: string | null;
  allowedLocationIds?: number[] | null;
}

// Bootstrap writes users before businesses, while register foreign keys can
// lock the same rows in reverse. Share its transaction fence before taking
// any drawer locks so unrelated register operations can still run together.
export async function lockRegisterIdentity(tx: Transaction) {
  if (env.syncEnabled) await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(242,2)`);
}

async function lockRegisterSession(tx: Transaction, businessId: number, sessionId: number, scope?: number[] | null) {
  await lockRegisterIdentity(tx);
  const [session] = await tx
    .select({ ...getTableColumns(registerSessions), locationId: registers.locationId })
    .from(registerSessions)
    .innerJoin(registers, and(eq(registers.id, registerSessions.registerId), eq(registers.businessId, businessId)))
    .where(and(eq(registerSessions.id, sessionId), eq(registerSessions.businessId, businessId)))
    .for("update", { of: registerSessions });
  if (!session) throw new NotFoundError("Session not found.");
  assertLocationInScope(session.locationId, scope);
  return session;
}

const CASH_MOVEMENT_DELTA = sql`CASE
  WHEN ${registerTransactions.type} IN ('cash_out', 'cash_refund', 'safe_deposit', 'adjustment_out')
    THEN -${registerTransactions.amount}
  ELSE ${registerTransactions.amount}
END`;

/** Manual (form-driven) movement types — direction carried by the type. */
export type ManualMovementType =
  | "cash_in"
  | "cash_out"
  | "safe_deposit"
  | "safe_withdrawal"
  | "adjustment_in"
  | "adjustment_out";

/** Default denomination sheet offered when a business has not configured one. */
export const DEFAULT_DENOMINATIONS = [1000, 500, 200, 100, 50, 20, 10, 5, 2, 1];

/**
 * Validates a counted denomination sheet (Phase 1). The rendered total must
 * equal the single-amount the user entered — the sheet documents the count,
 * it never replaces it.
 */
export function validateDenominationSheet(
  sheet: DenominationCount[] | null | undefined,
  expectedTotal: number,
): DenominationCount[] | null {
  if (sheet === undefined || sheet === null) return null;
  if (!Array.isArray(sheet) || sheet.length === 0 || sheet.length > 30) {
    throw new BadRequestError(
      "Denomination sheet must contain between 1 and 30 rows.",
    );
  }
  const seen = new Set<number>();
  let sum = 0;
  for (const row of sheet) {
    if (
      !row ||
      typeof row.value !== "number" ||
      !Number.isFinite(row.value) ||
      row.value <= 0
    ) {
      throw new BadRequestError("Denomination values must be positive numbers.");
    }
    if (!Number.isInteger(row.count) || row.count < 0) {
      throw new BadRequestError("Denomination counts must be zero or more.");
    }
    if (seen.has(row.value)) {
      throw new BadRequestError(
        `Denomination ${row.value} appears more than once.`,
      );
    }
    seen.add(row.value);
    sum += row.value * row.count;
  }
  if (roundMoney(sum) !== roundMoney(expectedTotal)) {
    throw new BadRequestError(
      `The denomination sheet totals ৳${roundMoney(sum)} but ৳${roundMoney(expectedTotal)} was entered.`,
    );
  }
  return sheet;
}

export interface SessionSummary {
  id: number;
  registerId: number;
  registerName: string;
  locationId: number;
  locationName: string;
  userName: string;
  terminalId: number | null;
  terminalName: string | null;
  status: string;
  openingCash: number;
  expectedCash: number | null;
  blindCount?: boolean;
  closeWindow?: string;
  countedCash: number | null;
  difference: number | null;
  notes: string | null;
  openedAt: Date | null;
  closedAt: Date | null;
}

function formatOpenSession(summary: SessionSummary, policy: RegisterReconciliationPolicy | null): SessionSummary {
  return policy?.blindClose && summary.status === "open"
    ? { ...summary, expectedCash: null, blindCount: true } : summary;
}

function exceedsVarianceThreshold(difference: number, policy: RegisterReconciliationPolicy | null): boolean {
  if (!policy) return Math.abs(difference) > 0.01;
  return difference !== 0 && Math.abs(difference) >= (difference < 0 ? policy.shortageThreshold : policy.overageThreshold);
}

function shiftStart(session: { reopenedAt: Date | null; openedAt: Date | null }): Date {
  return session.reopenedAt ?? session.openedAt ?? new Date(0);
}

/** Expected cash = opening + sales + cash in + safe withdrawals + adjustments in − cash out − cash refunds − safe deposits − adjustments out. */
export async function computeExpectedCash(
  tx: Tx,
  sessionId: number,
  openingCash: number,
  /** G2-001: only transactions inside the CURRENT shift window count —
   * a reopen reuses the session row, and the prior shift's movements are
   * already baked into the counted sheet that became the new opening. */
  shiftStartedAt: Date | null = null,
): Promise<number> {
  const [row] = await tx
    .select({
      delta: sql<string>`COALESCE(SUM(${CASH_MOVEMENT_DELTA}), 0)`,
    })
    .from(registerTransactions)
    .where(
      and(
        eq(registerTransactions.sessionId, sessionId),
        shiftStartedAt
          ? gt(registerTransactions.createdAt, shiftStartedAt)
          : undefined,
      ),
    );
  return roundMoney(openingCash + Number(row?.delta ?? 0));
}

function toSummary(
  row: {
    id: number;
    registerId: number;
    registerName: string;
    locationId: number;
    locationName: string;
    userName: string;
    terminalId: number | null;
    terminalName: string | null;
    status: string;
    openingCash: number;
    expectedCash: number | null;
    countedCash: number | null;
    difference: number | null;
    notes: string | null;
    openedAt: Date | null;
    closedAt: Date | null;
  },
  expectedOverride?: number,
): SessionSummary {
  return {
    id: row.id,
    registerId: row.registerId,
    registerName: row.registerName,
    locationId: row.locationId,
    locationName: row.locationName,
    userName: row.userName,
    terminalId: row.terminalId,
    terminalName: row.terminalName,
    status: row.status,
    openingCash: Number(row.openingCash),
    expectedCash: expectedOverride ?? Number(row.expectedCash ?? 0),
    countedCash: row.countedCash === null ? null : Number(row.countedCash),
    difference: row.difference === null ? null : Number(row.difference),
    notes: row.notes,
    openedAt: row.openedAt,
    closedAt: row.closedAt,
  };
}

const sessionSelect = {
  id: registerSessions.id,
  registerId: registerSessions.registerId,
  registerName: registers.name,
  locationId: locations.id,
  locationName: locations.name,
  userName: users.fullName,
  terminalId: registerSessions.terminalId,
  terminalName: posTerminals.name,
  status: registerSessions.status,
  openingCash: registerSessions.openingCash,
  expectedCash: registerSessions.expectedCash,
  countedCash: registerSessions.countedCash,
  countedDenominations: registerSessions.countedDenominations,
  difference: registerSessions.difference,
  notes: registerSessions.notes,
  openedAt: registerSessions.openedAt,
  closedAt: registerSessions.closedAt,
  reopenedAt: registerSessions.reopenedAt,
};

function sessionBaseQuery(executor: Pick<typeof db, "select"> = db) {
  // Composite FKs already guarantee register/location/session rows share
  // the same business, so the joins need no extra business predicate.
  return executor
    .select(sessionSelect)
    .from(registerSessions)
    .innerJoin(registers, eq(registers.id, registerSessions.registerId))
    .innerJoin(locations, eq(locations.id, registers.locationId))
    .innerJoin(users, eq(users.id, registerSessions.userId))
    .leftJoin(posTerminals, eq(posTerminals.id, registerSessions.terminalId));
}

export async function listClosedRegisterSessions(businessId: number, locationId: number) {
  return sessionBaseQuery().where(and(
    eq(registerSessions.businessId, businessId), eq(registers.locationId, locationId), eq(registerSessions.status, "closed"),
  )).orderBy(desc(registerSessions.closedAt), desc(registerSessions.id)).limit(25);
}

/** Registers at the caller's (server-verified) location, with open sessions. */
export async function listRegisters(
  businessId: number,
  locationId: number,
): Promise<
  {
    id: number;
    name: string;
    status: string;
    openSession: {
      id: number;
      userName: string;
      openingCash: number;
      openedAt: Date | null;
    } | null;
  }[]
> {
  const rows = await db
    .select({
      id: registers.id,
      name: registers.name,
      status: registers.status,
      sessionId: registerSessions.id,
      sessionUser: users.fullName,
      sessionOpening: registerSessions.openingCash,
      sessionOpenedAt: registerSessions.openedAt,
    })
    .from(registers)
    .leftJoin(
      registerSessions,
      and(
        eq(registerSessions.registerId, registers.id),
        eq(registerSessions.status, "open"),
      ),
    )
    .leftJoin(users, eq(users.id, registerSessions.userId))
    .where(
      and(
        eq(registers.businessId, businessId),
        eq(registers.locationId, locationId),
      ),
    )
    .orderBy(asc(registers.id));

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    status: row.status,
    openSession:
      row.sessionId !== null
        ? {
            id: row.sessionId,
            userName: row.sessionUser ?? "",
            openingCash: Number(row.sessionOpening ?? 0),
            openedAt: row.sessionOpenedAt,
          }
        : null,
  }));
}

export async function createRegister(
  businessId: number,
  locationId: number,
  name: string,
): Promise<{ id: number; name: string; status: string }> {
  const [existing] = await db
    .select({ id: registers.id })
    .from(registers)
    .where(
      and(
        eq(registers.businessId, businessId),
        eq(registers.locationId, locationId),
        eq(registers.name, name),
      ),
    );
  if (existing) {
    throw new ConflictError("A register with this name already exists here.");
  }
  const [created] = await db
    .insert(registers)
    .values({ businessId, locationId, name })
    .returning({ id: registers.id, name: registers.name, status: registers.status });
  if (!created) {
    throw new Error("Register insert returned no row.");
  }
  return created;
}

export async function updateRegister(
  businessId: number,
  registerId: number,
  input: { name?: string; status?: "active" | "inactive" },
): Promise<{ id: number; name: string; status: string }> {
  const [existing] = await db
    .select()
    .from(registers)
    .where(
      and(eq(registers.id, registerId), eq(registers.businessId, businessId)),
    );
  if (!existing) {
    throw new NotFoundError("Register not found.");
  }
  if (input.status === "inactive" && existing.status === "active") {
    const [open] = await db
      .select({ id: registerSessions.id })
      .from(registerSessions)
      .where(
        and(
          eq(registerSessions.registerId, registerId),
          eq(registerSessions.status, "open"),
        ),
      );
    if (open) {
      throw new ConflictError(
        "Close the open session before deactivating this register.",
      );
    }
  }
  const [updated] = await db
    .update(registers)
    .set({
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      updatedAt: new Date(),
    })
    .where(eq(registers.id, registerId))
    .returning({
      id: registers.id,
      name: registers.name,
      status: registers.status,
    });
  if (!updated) {
    throw new Error("Register update returned no row.");
  }
  return updated;
}

/** Opens a session: one open drawer per register and per cashier. */
export async function openSession(
  businessId: number,
  userId: number,
  locationId: number,
  registerId: number,
  openingCash: number,
  terminalId: number | null = null,
  allowMultipleSessions = false,
  opts: {
    parent?: Transaction;
    openingDenominations?: DenominationCount[] | null;
    actorRole?: string | null;
    requestId?: string | null;
  } = {},
): Promise<SessionSummary> {
  if (openingCash < 0) {
    throw new BadRequestError("Opening cash cannot be negative.");
  }
  const openingDenominations = validateDenominationSheet(
    opts.openingDenominations,
    openingCash,
  );
  const summary = await (opts.parent ?? db).transaction(async (tx) => {
    await lockRegisterIdentity(tx);
    await lockCounterMode(tx,businessId);
    const [register] = await tx
      .select()
      .from(registers)
      .where(
        and(
          eq(registers.id, registerId),
          eq(registers.businessId, businessId),
        ),
      )
      .for("update");
    if (!register) {
      throw new NotFoundError("Register not found.");
    }
    if (register.locationId !== locationId) {
      // The register belongs to another location of this business — do not
      // reveal which; the location-scoped list is the only way to find one.
      throw new NotFoundError("Register not found.");
    }
    if (register.status !== "active") {
      throw new BadRequestError("This register is deactivated.");
    }
    const [registerOpen] = await tx
      .select({ id: registerSessions.id })
      .from(registerSessions)
      .where(
        and(
          eq(registerSessions.registerId, registerId),
          eq(registerSessions.status, "open"),
        ),
      )
      .for("update", { of: registerSessions });
    if (registerOpen) {
      throw new ConflictError(
        "This register already has an open session. Close it first.",
      );
    }
    const userShifts = await tx
      .select({ id: registerSessions.id, terminalId: registerSessions.terminalId })
      .from(registerSessions)
      .where(
        and(
          eq(registerSessions.userId, userId),
          eq(registerSessions.businessId, businessId),
          eq(registerSessions.status, "open"),
        ),
      )
      .for("update", { of: registerSessions });
    // All open shifts must be on distinct, explicitly assigned terminals.
    if (userShifts.some(other =>
      !allowMultipleSessions || terminalId === null ||
      other.terminalId === null || other.terminalId === terminalId
    )) {
      throw new ConflictError(
        "You already have an open register session. Close it first.",
      );
    }

    const [session] = await tx
      .insert(registerSessions)
      .values({
        businessId,
        registerId,
        userId,
        openingCash: roundMoney(openingCash),
        terminalId,
        ...(openingDenominations ? { openingDenominations } : {}),
      })
      .returning();
    if (!session) {
      throw new Error("Session insert returned no row.");
    }

    await recordAuditInTx(tx, {
      businessId,
      actorUserId: userId,
      action: "register.opened",
      entityType: "register_session",
      entityId: session.id,
      locationId: register.locationId,
      actorRole: opts.actorRole ?? null,
      requestId: opts.requestId ?? null,
      metadata: {
        registerId,
        registerName: register.name,
        openingCash: roundMoney(openingCash),
        countedByDenominations: openingDenominations !== null,
        terminalId,
      },
    });

    const [row] = await tx
      .select(sessionSelect)
      .from(registerSessions)
      .innerJoin(
        registers,
        and(
          eq(registers.id, registerSessions.registerId),
          eq(registers.businessId, businessId),
        ),
      )
      .innerJoin(
        locations,
        and(
          eq(locations.id, registers.locationId),
          eq(locations.businessId, businessId),
        ),
      )
      .innerJoin(users, eq(users.id, registerSessions.userId))
      .leftJoin(posTerminals, eq(posTerminals.id, registerSessions.terminalId))
      .where(eq(registerSessions.id, session.id));
    if (!row) {
      throw new Error("Session lookup failed.");
    }
    return formatOpenSession(toSummary(row, Number(session.openingCash)), await getRegisterReconciliationPolicy(businessId, tx));
  });
  if (!opts.parent) {
    publishRealtime(businessId, locationId, {
      kind: "register.changed",
      locationId,
    });
  }
  return summary;
}

/** The caller's own open session, if any. */
export async function getCurrentSession(
  businessId: number,
  userId: number,
  options: { terminalId: number | null; includeCloseWindow?: boolean },
): Promise<SessionSummary | null> {
  // Legacy callers without a counter may inspect one unambiguous shift only.
  const [row, second] = await sessionBaseQuery()
    .where(
      and(
        eq(registerSessions.businessId, businessId),
        eq(registerSessions.userId, userId),
        options.terminalId === null ? undefined : eq(registerSessions.terminalId, options.terminalId),
        eq(registerSessions.status, "open"),
      ),
    )
    .limit(2);
  if (!row || second) return null;
  const policy = await getRegisterReconciliationPolicy(businessId);
  const expected = policy?.blindClose ? undefined : await computeExpectedCash(
    db,
    row.id,
    Number(row.openingCash),
    row.reopenedAt,
  );
  const summary = formatOpenSession(toSummary(row, expected), policy);
  if (options.includeCloseWindow) summary.closeWindow = shiftStart(row).toISOString();
  return summary;
}

function assertSessionMayBeOperated(
  session: { userId: number; status: string },
  callerUserId: number,
  callerIsOwner: boolean,
): void {
  if (session.status !== "open") {
    throw new ConflictError("This session is already closed.");
  }
  if (session.userId !== callerUserId && !callerIsOwner) {
    throw new ForbiddenError(
      "You can only operate your own register session.",
    );
  }
}

export async function addCashMovement(
  businessId: number,
  callerUserId: number,
  callerIsOwner: boolean,
  sessionId: number,
  type: ManualMovementType,
  amount: number,
  note?: string,
  opts: {
    parent?: Transaction;
    operationId?: string;
    recipientUserId?: number | null;
    referenceNo?: string | null;
    approvalToken?: string | null;
  } & SessionAuditContext = {},
): Promise<SessionSummary> {
  if (amount <= 0) {
    throw new BadRequestError("Amount must be greater than zero.");
  }
  // Drop metadata only belongs to a drawer→safe deposit; other movement
  // types reject it so the fields never carry silent meanings.
  if (type !== "safe_deposit" && (opts.recipientUserId != null || opts.referenceNo)) {
    throw new BadRequestError(
      "Recipient and reference number only apply to cash drops (safe deposit).",
    );
  }
  return (opts.parent ?? db).transaction(async (tx) => {
    const session = await lockRegisterSession(tx, businessId, sessionId, opts.allowedLocationIds);
    assertSessionMayBeOperated(session, callerUserId, callerIsOwner);

    if(opts.operationId){
      const prior=await tx.execute(sql`SELECT id FROM register_transactions WHERE business_id=${businessId}
        AND client_op_id=${opts.operationId}`);
      if(prior.rowCount) throw new ConflictError("Movement already recorded. Check the shift history.");
    }
    // G1-01: manager approval when the business requires it for cash
    // movements — the policy used to be a silent no-op (a token was
    // consumed IF one was sent, but the policy was never consulted, so any
    // cashier could post a movement with no token at all). Same contract as
    // refunds: required → missing token is 403; consumed inside this
    // transaction so a rollback un-burns the token.
    let approvalId: number | null = null;
    if (await isApprovalRequired(businessId, "cash_movement", tx)) {
      if (!opts.approvalToken) {
        throw new ForbiddenError(
          "A manager approval is required for this cash movement.",
        );
      }
      const approval = await consumeApprovalInTx(tx, businessId, {
        token: opts.approvalToken,
        opType: "cash_movement",
        payload: { type, amount: roundMoney(amount) },
        entityType: "register_session",
        entityId: sessionId,
        actorUserId: callerUserId,
        locationId: session.locationId,
      });
      approvalId = approval.id;
    }

    await tx.insert(registerTransactions).values({
      businessId,
      sessionId,
      userId: callerUserId,
      type,
      amount: roundMoney(amount),
      referenceType: "manual",
      clientOpId:opts.operationId ?? null,
      note: note ?? null,
      ...(type === "safe_deposit" && opts.recipientUserId != null
        ? { recipientUserId: opts.recipientUserId }
        : {}),
      ...(type === "safe_deposit" && opts.referenceNo
        ? { referenceNo: opts.referenceNo }
        : {}),
    });

    await recordAuditInTx(tx, {
      businessId,
      actorUserId: callerUserId,
      action: "cash.movement",
      approvalId,
      locationId: session.locationId,
      entityType: "register_session",
      entityId: sessionId,
      actorRole: opts.actorRole ?? null,
      requestId: opts.requestId ?? null,
      metadata: {
        movementType: type,
        amount: roundMoney(amount),
        isDrop: type === "safe_deposit",
        note: note ?? null,
      },
    });

    const expected = await computeExpectedCash(
      tx,
      sessionId,
      Number(session.openingCash),
      session.reopenedAt,
    );
    return formatOpenSession({
      id: session.id,
      registerId: session.registerId,
      registerName: "",
      locationId: 0,
      locationName: "",
      userName: "",
      terminalId: session.terminalId,
      terminalName: null,
      status: session.status,
      openingCash: Number(session.openingCash),
      expectedCash: expected,
      countedCash: null,
      difference: null,
      notes: session.notes,
      openedAt: session.openedAt,
      closedAt: session.closedAt,
    }, await getRegisterReconciliationPolicy(businessId, tx));
  });
}

export interface RegisterTransactionView {
  id: number;
  type: string;
  amount: number;
  referenceType: string | null;
  referenceId: number | null;
  note: string | null;
  userName: string;
  createdAt: Date | null;
  /** Cash-drop metadata (safe_deposit only). */
  recipientUserId: number | null;
  recipientName: string | null;
  referenceNo: string | null;
  confirmedBy: number | null;
  confirmedByName: string | null;
  confirmedAt: Date | null;
}

interface RegisterCountView {
  id: string;
  countId?: number;
  kind: "mid_shift" | "close" | "recount";
  sourceCountId?: number | null;
  verified?: boolean;
  currentShift?: boolean;
  expectedCash: number;
  countedCash: number;
  difference: number;
  countedDenominations: DenominationCount[] | null;
  notes: string | null;
  createdAt: Date | null;
}

export async function getSessionDetail(
  businessId: number,
  callerUserId: number,
  callerIsOwner: boolean,
  hasSettingsView: boolean,
  sessionId: number,
  /**
   * L3-003: location scope for settings.view holders — a manager may only
   * inspect sessions at locations they are ASSIGNED to (counted cash is
   * money data). Owners (wildcard) keep the business-wide view.
   */
  accessibleLocationIds: number[] | null = null,
): Promise<SessionSummary & { transactions: RegisterTransactionView[]; counts: RegisterCountView[] }> {
  const [row] = await sessionBaseQuery()
    .where(
      and(
        eq(registerSessions.businessId, businessId),
        eq(registerSessions.id, sessionId),
      ),
    )
    .limit(1);
  if (!row) {
    throw new NotFoundError("Session not found.");
  }
  // Cashiers may only inspect their own sessions; settings.view holders
  // and owners may inspect sessions within their location scope.
  const sessionUserIdRow = await db
    .select({ userId: registerSessions.userId })
    .from(registerSessions)
    .where(eq(registerSessions.id, sessionId));
  const ownerId = sessionUserIdRow[0]?.userId;
  if (ownerId !== undefined && ownerId !== callerUserId && !callerIsOwner && !hasSettingsView) {
    throw new ForbiddenError("You can only view your own register sessions.");
  }
  if (!callerIsOwner) assertLocationInScope(row.locationId, accessibleLocationIds);
  const policy = await getRegisterReconciliationPolicy(businessId);
  if (row.status === "open" && policy?.blindClose) {
    return { ...formatOpenSession(toSummary(row), policy), transactions: [], counts: [] };
  }
  const transactions = await db
    .select({
      id: registerTransactions.id,
      type: registerTransactions.type,
      amount: registerTransactions.amount,
      referenceType: registerTransactions.referenceType,
      referenceId: registerTransactions.referenceId,
      note: registerTransactions.note,
      userName: users.fullName,
      createdAt: registerTransactions.createdAt,
      recipientUserId: registerTransactions.recipientUserId,
      referenceNo: registerTransactions.referenceNo,
      confirmedBy: registerTransactions.confirmedBy,
      confirmedAt: registerTransactions.confirmedAt,
    })
    .from(registerTransactions)
    .innerJoin(users, eq(users.id, registerTransactions.userId))
    .where(eq(registerTransactions.sessionId, sessionId))
    .orderBy(desc(registerTransactions.id));

  // Names for drop recipient / confirmer (single query, then map).
  const nameIds = new Set<number>();
  for (const t of transactions) {
    if (t.recipientUserId) nameIds.add(t.recipientUserId);
    if (t.confirmedBy) nameIds.add(t.confirmedBy);
  }
  const nameById = new Map<number, string>();
  if (nameIds.size > 0) {
    const nameRows = await db
      .select({ id: users.id, fullName: users.fullName })
      .from(users)
      .where(sql`${users.id} IN (${sql.join([...nameIds].map((id) => sql`${id}`), sql`, `)})`);
    for (const r of nameRows) nameById.set(r.id, r.fullName);
  }

  const expected =
    row.status === "open"
      ? await computeExpectedCash(db, row.id, Number(row.openingCash), row.reopenedAt)
      : Number(row.expectedCash ?? 0);
  const [recordedCounts, closures] = await Promise.all([
    db.select().from(registerReconciliations).where(and(
      eq(registerReconciliations.businessId, businessId), eq(registerReconciliations.sessionId, sessionId),
    )).orderBy(desc(registerReconciliations.id)).limit(50),
    db.select({ id: auditLog.id, metadata: auditLog.metadata, createdAt: auditLog.createdAt })
      .from(auditLog).where(and(eq(auditLog.businessId, businessId), eq(auditLog.entityId, sessionId),
        eq(auditLog.entityType, "register_session"), eq(auditLog.action, "register.closed")))
      .orderBy(desc(auditLog.id)).limit(50),
  ]);
  const ids = recordedCounts.filter((count) => count.kind !== "mid_shift").map((count) => count.id);
  const reviews = ids.length ? await db.select({ id: auditLog.entityId }).from(auditLog).where(and(
    eq(auditLog.businessId, businessId), inArray(auditLog.entityId, ids),
    eq(auditLog.entityType, "register_reconciliation"), eq(auditLog.action, "register.count_verified"),
  )) : [];
  const verified = new Set(reviews.map(({ id }) => id));
  const counts: RegisterCountView[] = recordedCounts.map((count) => ({
    id: `count-${count.id}`, countId: count.id, kind: count.kind === "closing" ? "close" : count.kind,
    expectedCash: count.expectedCash, countedCash: count.countedCash, difference: count.difference,
    sourceCountId: count.sourceCountId, countedDenominations: count.countedDenominations, notes: count.notes,
    createdAt: count.createdAt, verified: verified.has(count.id),
    currentShift: count.shiftStartedAt?.getTime() === shiftStart(row).getTime(),
  }));
  for (const closure of closures) {
    const { expectedCash, countedCash, difference, countedDenominations, notes, closedAt, countId } = closure.metadata;
    if (typeof countId === "number") continue;
    if (typeof expectedCash !== "number" || typeof countedCash !== "number" || typeof difference !== "number") continue;
    counts.push({
      id: `close-${closure.id}`, kind: "close", expectedCash, countedCash, difference,
      createdAt: typeof closedAt === "string" && Number.isFinite(Date.parse(closedAt)) ? new Date(closedAt) : closure.createdAt,
      countedDenominations: Array.isArray(countedDenominations) ? countedDenominations as DenominationCount[] : null,
      notes: typeof notes === "string" ? notes : null,
    });
  }
  const closedAt = row.closedAt;
  if (closedAt && row.countedCash !== null && row.difference !== null &&
      !counts.some((count) => count.kind === "close" && count.createdAt &&
        Math.abs(count.createdAt.getTime() - closedAt.getTime()) < 10_000 &&
        count.countedCash === row.countedCash && count.difference === row.difference)) {
    counts.push({
      id: `close-current-${row.id}`, kind: "close", expectedCash: expected, countedCash: Number(row.countedCash),
      difference: Number(row.difference), countedDenominations: row.countedDenominations, notes: row.notes, createdAt: row.closedAt,
    });
  }
  counts.sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));

  return {
    ...toSummary(row, expected),
    counts: counts.slice(0, 50),
    transactions: transactions.map((t) => ({
      ...t,
      amount: Number(t.amount),
      recipientName: t.recipientUserId ? nameById.get(t.recipientUserId) ?? null : null,
      confirmedByName: t.confirmedBy ? nameById.get(t.confirmedBy) ?? null : null,
    })),
  };
}

/**
 * A status read is advisory. At close we repeat it under the shift lock also
 * taken when reserving offline stock or initiating a native payment. Expose
 * counts only, so a blind cashier cannot learn the outstanding amounts.
 */
export async function getShiftCloseBlockers(
  businessId: number,
  shiftId: number,
  tx: Tx = db,
) {
  // Both clients use this optional pilot table. Expired reservations still
  // own stock until the terminal returns them or acknowledges the receipt.
  const grants = await tx.execute(sql`SELECT to_regclass('android_offline_grants') AS name`);
  const offline = grants.rows[0]?.name ? sql`(
    SELECT count(*)::int FROM android_offline_grants
    WHERE business_id=${businessId} AND shift_id=${shiftId} AND state IN ('ready','posted')
  )` : sql`0`;
  const { rows: [row] } = await tx.execute(sql`
    SELECT ${offline} AS offline, count(*)::int AS payments
    FROM pos_card_checkouts
    WHERE business_id=${businessId} AND status IN ('pending','review')
      AND payload->>'nativeShift'=${String(shiftId)}`);
  return { offline: Number(row!.offline), payments: Number(row!.payments) };
}

/** Closes the drawer: computes expected vs counted and stores the variance. */
export async function closeSession(
  businessId: number,
  callerUserId: number,
  callerIsOwner: boolean,
  sessionId: number,
  countedCash: number,
  notes?: string,
  opts: {
    countedDenominations?: DenominationCount[] | null;
    parent?: Transaction;
    countRequestId?: string | undefined;
    // Legacy native clients send no token (null). Web close omits this option.
    nativeCloseWindow?: string | null;
    offline?: { lock(tx: Transaction): Promise<void>; commit(tx: Transaction): Promise<void> };
  } & SessionAuditContext = {},
): Promise<SessionSummary> {
  if (countedCash < 0) {
    throw new BadRequestError("Counted cash cannot be negative.");
  }
  const countedDenominations = validateDenominationSheet(
    opts.countedDenominations,
    countedCash,
  );
  return (opts.parent ?? db).transaction(async (tx) => {
    await opts.offline?.lock(tx);
    const session = await lockRegisterSession(tx, businessId, sessionId, opts.allowedLocationIds);
    // A manager can reopen the same session id. A delayed first submission
    // must never apply its count to the next shift in that drawer.
    if (opts.nativeCloseWindow !== undefined &&
      (opts.nativeCloseWindow === null ? session.reopenedAt != null :
        opts.nativeCloseWindow !== shiftStart(session).toISOString())) {
      throw new ConflictError("Refresh your shift and count the drawer again.");
    }
    if (opts.countRequestId) {
      const [prior] = await tx.select().from(registerReconciliations).where(and(
        eq(registerReconciliations.businessId, businessId), eq(registerReconciliations.sessionId, sessionId),
        eq(registerReconciliations.requestId, opts.countRequestId),
      ));
      if (prior) {
        if (prior.kind !== "closing" || prior.createdBy !== callerUserId || session.status !== "closed" ||
          prior.shiftStartedAt?.getTime() !== shiftStart(session).getTime() || prior.countedCash !== roundMoney(countedCash) ||
          prior.notes !== (notes ?? null) || canonicalJsonStringify(prior.countedDenominations) !== canonicalJsonStringify(countedDenominations)) {
          throw new ConflictError("This count request was already used for different closing details.");
        }
        const [closed] = await sessionBaseQuery(tx).where(and(eq(registerSessions.id, sessionId), eq(registerSessions.businessId, businessId)));
        if (!closed) throw new NotFoundError("Register session not found.");
        return toSummary(closed);
      }
    }
    assertSessionMayBeOperated(session, callerUserId, callerIsOwner);
    const blockers = await getShiftCloseBlockers(businessId, sessionId, tx);
    if (blockers.offline) throw new ConflictError("Upload offline receipts and return unused allowances before closing.");
    if (blockers.payments) throw new ConflictError("Check the pending verified payment before closing this shift.");
    const policy = await getRegisterReconciliationPolicy(businessId, tx);

    const expected = await computeExpectedCash(
      tx,
      sessionId,
      Number(session.openingCash),
      session.reopenedAt,
    );
    const counted = roundMoney(countedCash);
    const difference = roundMoney(counted - expected);

    const closedAt = new Date();
    const [closingCount] = await tx.insert(registerReconciliations).values({
      businessId, sessionId, kind: "closing", shiftStartedAt: shiftStart(session), requestId: opts.countRequestId ?? null,
      expectedCash: expected, countedCash: counted, difference, countedDenominations, notes: notes ?? null, createdBy: callerUserId,
      createdAt: closedAt,
    }).returning({ id: registerReconciliations.id });
    if (!closingCount) throw new Error("Closing count insert returned no row.");
    await tx
      .update(registerSessions)
      .set({
        status: "closed",
        expectedCash: expected,
        countedCash: counted,
        difference,
        notes: notes ?? session.notes,
        closedAt,
        countedDenominations,
      })
      .where(eq(registerSessions.id, sessionId));

    await recordAuditInTx(tx, {
      businessId,
      actorUserId: callerUserId,
      action: "register.closed",
      locationId: session.locationId,
      entityType: "register_session",
      entityId: sessionId,
      actorRole: opts.actorRole ?? null,
      requestId: opts.requestId ?? null,
      metadata: {
        registerId: session.registerId,
        countId: closingCount.id,
        expectedCash: expected,
        countedCash: counted,
        difference,
        countedByDenominations: countedDenominations !== null,
        countedDenominations,
        notes: notes ?? null,
        closedAt: closedAt.toISOString(),
      },
    });

    const [row] = await tx
      .select(sessionSelect)
      .from(registerSessions)
      .innerJoin(
        registers,
        and(
          eq(registers.id, registerSessions.registerId),
          eq(registers.businessId, businessId),
        ),
      )
      .innerJoin(
        locations,
        and(
          eq(locations.id, registers.locationId),
          eq(locations.businessId, businessId),
        ),
      )
      .innerJoin(users, eq(users.id, registerSessions.userId))
      .leftJoin(posTerminals, eq(posTerminals.id, registerSessions.terminalId))
      .where(eq(registerSessions.id, sessionId));
    if (!row) {
      throw new Error("Session lookup failed after close.");
    }
    const closed = toSummary(row, expected);
    if (exceedsVarianceThreshold(difference, policy)) {
      await notifyRegisterDiscrepancy(tx, {
        businessId,
        sessionId: row.id,
        registerName: closed.registerName || `Register ${closed.registerId}`,
        difference,
        countKey: `close:${closingCount.id}`,
      });
    }
    await opts.offline?.commit(tx);
    if (!opts.parent) {
      publishRealtime(businessId, closed.locationId, {
        kind: "register.changed",
        locationId: closed.locationId,
      });
    }
    return closed;
  });
}

/**
 * Mid-shift blind count (Phase 1). Records an interim expected-vs-counted
 * variance WITHOUT changing the session's expected cash — a count event,
 * never a movement. Large variances alert the same notification channel the
 * close path uses, so a drifting drawer is caught before shift end.
 */
export async function reconcileSession(
  businessId: number,
  callerUserId: number,
  callerIsOwner: boolean,
  sessionId: number,
  countedCash: number,
  countedDenominations?: DenominationCount[] | null,
  notes?: string,
  auditCtx: SessionAuditContext = {},
): Promise<{ session: SessionSummary; reconciliationId: number; expected: number | null; difference: number | null }> {
  if (countedCash < 0) {
    throw new BadRequestError("Counted cash cannot be negative.");
  }
  const denominations = validateDenominationSheet(countedDenominations, countedCash);
  return db.transaction(async (tx) => {
    const session = await lockRegisterSession(tx, businessId, sessionId, auditCtx.allowedLocationIds);
    assertSessionMayBeOperated(session, callerUserId, callerIsOwner);
    const policy = await getRegisterReconciliationPolicy(businessId, tx);

    const expected = await computeExpectedCash(
      tx,
      sessionId,
      Number(session.openingCash),
      session.reopenedAt,
    );
    const counted = roundMoney(countedCash);
    const difference = roundMoney(counted - expected);

    const [reconciliation] = await tx
      .insert(registerReconciliations)
      .values({
        businessId,
        sessionId,
        shiftStartedAt: shiftStart(session),
        expectedCash: expected,
        countedCash: counted,
        difference,
        ...(denominations ? { countedDenominations: denominations } : {}),
        notes: notes ?? null,
        createdBy: callerUserId,
      })
      .returning({ id: registerReconciliations.id });
    if (!reconciliation) {
      throw new Error("Reconciliation insert returned no row.");
    }

    await recordAuditInTx(tx, {
      businessId,
      actorUserId: callerUserId,
      action: "register.reconciled",
      locationId: session.locationId,
      entityType: "register_session",
      entityId: sessionId,
      actorRole: auditCtx.actorRole ?? null,
      requestId: auditCtx.requestId ?? null,
      metadata: {
        reconciliationId: reconciliation.id,
        expectedCash: expected,
        countedCash: counted,
        difference,
      },
    });

    if (!policy?.blindClose && exceedsVarianceThreshold(difference, policy)) {
      await notifyRegisterDiscrepancy(tx, {
        businessId,
        sessionId,
        registerName: `Register ${session.registerId}`,
        difference,
        countKey: `mid-shift:${reconciliation.id}`,
      });
    }

    return {
      session: formatOpenSession({
        id: session.id,
        registerId: session.registerId,
        registerName: "",
        locationId: 0,
        locationName: "",
        userName: "",
        terminalId: session.terminalId,
        terminalName: null,
        status: session.status,
        openingCash: Number(session.openingCash),
        expectedCash: expected,
        countedCash: null,
        difference: null,
        notes: session.notes,
        openedAt: session.openedAt,
        closedAt: session.closedAt,
      }, policy),
      reconciliationId: reconciliation.id,
      expected: policy?.blindClose ? null : expected,
      difference: policy?.blindClose ? null : difference,
    };
  });
}

export async function recordRegisterRecount(
  businessId: number, actorUserId: number, sessionId: number,
  input: { countId: number; requestId: string; countedCash: number; notes: string; approvalToken: string; countedDenominations?: DenominationCount[] | undefined },
  scope: number[] | null,
) {
  const countedDenominations = validateDenominationSheet(input.countedDenominations, input.countedCash);
  const countedCash = roundMoney(input.countedCash);
  return db.transaction(async (tx) => {
    const session = await lockRegisterSession(tx, businessId, sessionId, scope);
    const counts = and(eq(registerReconciliations.businessId, businessId), eq(registerReconciliations.sessionId, sessionId));
    const [prior] = await tx.select().from(registerReconciliations)
      .where(and(counts, eq(registerReconciliations.requestId, input.requestId)));
    if (prior) {
      if (prior.kind !== "recount" || prior.createdBy !== actorUserId || prior.sourceCountId !== input.countId ||
        prior.countedCash !== countedCash || prior.notes !== input.notes ||
        canonicalJsonStringify(prior.countedDenominations) !== canonicalJsonStringify(countedDenominations)) {
        throw new ConflictError("This count request was already used for different recount details.");
      }
      return { countId: prior.id, difference: prior.difference };
    }
    const [original] = await tx.select().from(registerReconciliations)
      .where(and(counts, eq(registerReconciliations.id, input.countId), eq(registerReconciliations.kind, "closing")));
    if (session.status !== "closed" || !original || original.shiftStartedAt?.getTime() !== shiftStart(session).getTime()) {
      throw new ConflictError("Select the first closing count for the current closed shift.");
    }
    const approval = await consumeApprovalInTx(tx, businessId, {
      token: input.approvalToken, opType: "register.recount", entityType: "register_session", entityId: sessionId,
      actorUserId, locationId: session.locationId,
      payload: { countId: input.countId, countedCash, countedDenominations, notes: input.notes, requestId: input.requestId },
    });
    const difference = roundMoney(countedCash - original.expectedCash);
    const [recount] = await tx.insert(registerReconciliations).values({
      businessId, sessionId, sourceCountId: original.id, kind: "recount", shiftStartedAt: original.shiftStartedAt,
      requestId: input.requestId, countedCash, countedDenominations, notes: input.notes, difference,
      expectedCash: original.expectedCash, createdBy: actorUserId,
    }).returning({ id: registerReconciliations.id });
    if (!recount) throw new Error("Recount insert returned no row.");
    await recordAuditInTx(tx, {
      businessId, actorUserId, locationId: session.locationId, action: "register.recount_recorded",
      entityType: "register_reconciliation", entityId: recount.id, approvalId: approval.id,
      metadata: { sessionId, sourceCountId: original.id, countedCash, expectedCash: original.expectedCash, difference },
    });
    return { countId: recount.id, difference };
  });
}

export async function verifyRegisterCount(
  businessId: number, actorUserId: number, sessionId: number, countId: number,
  approvalToken: string, scope: number[] | null,
) {
  return db.transaction(async (tx) => {
    const session = await lockRegisterSession(tx, businessId, sessionId, scope);
    const [count] = await tx.select().from(registerReconciliations).where(and(
      eq(registerReconciliations.businessId, businessId), eq(registerReconciliations.sessionId, sessionId),
      eq(registerReconciliations.id, countId), inArray(registerReconciliations.kind, ["closing", "recount"]),
    ));
    if (!count) throw new NotFoundError("Closing count not found.");
    const [review] = await tx.select({ id: auditLog.id }).from(auditLog).where(and(
      eq(auditLog.businessId, businessId), eq(auditLog.entityType, "register_reconciliation"),
      eq(auditLog.entityId, countId), eq(auditLog.action, "register.count_verified"),
    ));
    if (review) return { countId, verified: true };
    if (session.status === "open" && count.shiftStartedAt?.getTime() === shiftStart(session).getTime()) {
      throw new ConflictError("Finish the shift before verifying its count.");
    }
    const approval = await consumeApprovalInTx(tx, businessId, {
      token: approvalToken, opType: "register.verify_count", entityType: "register_session", entityId: sessionId,
      actorUserId, locationId: session.locationId, payload: { countId },
    });
    if (count.createdBy === approval.approverUserId || count.createdBy === actorUserId) {
      throw new ForbiddenError("A manager who did not submit this count must verify it.");
    }
    await recordAuditInTx(tx, {
      businessId, actorUserId, locationId: session.locationId, action: "register.count_verified",
      entityType: "register_reconciliation", entityId: countId, approvalId: approval.id,
      metadata: { sessionId, approvedBy: approval.approverUserId },
    });
    return { countId, verified: true };
  });
}

/**
 * Controlled reopen of a closed session (Phase 1). ALWAYS requires a manager
 * approval token (op register.reopen) consumed inside the transaction. The
 * counted cash at close becomes the reopened session's opening float — the
 * money is still physically in the drawer — and the close variance survives
 * in the audit trail (before/after snapshots), not in mutable columns.
 */
export async function reopenSession(
  businessId: number,
  callerUserId: number,
  sessionId: number,
  approvalToken: string,
  reason?: string,
  auditCtx: SessionAuditContext = {},
): Promise<SessionSummary> {
  return db.transaction(async (tx) => {
    const session = await lockRegisterSession(tx, businessId, sessionId, auditCtx.allowedLocationIds);
    if (session.status !== "closed") {
      throw new ConflictError("Only a closed session can be reopened.");
    }
    const before = {
      status: session.status,
      openingCash: Number(session.openingCash),
      expectedCash: Number(session.expectedCash ?? 0),
      countedCash: Number(session.countedCash ?? 0),
      difference: Number(session.difference ?? 0),
      closedAt: session.closedAt,
    };

    const approval = await consumeApprovalInTx(tx, businessId, {
      token: approvalToken,
      opType: "register.reopen",
      entityType: "register_session",
      entityId: sessionId,
      actorUserId: callerUserId,
      locationId: session.locationId,
    });

    // The register must not have another open session, and must be active.
    const [register] = await tx
      .select()
      .from(registers)
      .where(
        and(eq(registers.id, session.registerId), eq(registers.businessId, businessId)),
      )
      .for("update");
    if (!register) {
      throw new NotFoundError("Register not found.");
    }
    if (register.status !== "active") {
      throw new BadRequestError("This register is deactivated.");
    }
    const [registerOpen] = await tx
      .select({ id: registerSessions.id })
      .from(registerSessions)
      .where(
        and(
          eq(registerSessions.registerId, session.registerId),
          eq(registerSessions.status, "open"),
        ),
      )
      .for("update", { of: registerSessions });
    if (registerOpen) {
      throw new ConflictError(
        "This register already has an open session. Close it first.",
      );
    }

    const reopenCash = Number(session.countedCash ?? session.openingCash);
    await tx
      .update(registerSessions)
      .set({
        status: "open",
        openingCash: roundMoney(reopenCash),
        // The counted sheet at close IS the physical float going forward.
        ...(session.countedDenominations
          ? { openingDenominations: session.countedDenominations }
          : {}),
        countedDenominations: null,
        expectedCash: null,
        countedCash: null,
        difference: null,
        closedAt: null,
        // G2-001: start a NEW shift window — expected cash from now on
        // counts only transactions created after this instant. Without it
        // the same session row re-sums every prior-shift movement on top
        // of the new opening (guaranteed false variance at the next close).
        reopenedAt: new Date(),
      })
      .where(eq(registerSessions.id, sessionId));

    await recordAuditInTx(tx, {
      businessId,
      actorUserId: callerUserId,
      action: "register.reopened",
      approvalId: approval.id,
      locationId: session.locationId,
      entityType: "register_session",
      entityId: sessionId,
      actorRole: auditCtx.actorRole ?? null,
      requestId: auditCtx.requestId ?? null,
      beforeState: before,
      afterState: { status: "open", openingCash: roundMoney(reopenCash) },
      metadata: {
        approvedBy: approval.approverUserId,
        approvalReason: approval.reason,
        callerReason: reason ?? null,
      },
    });

    return formatOpenSession({
      id: session.id,
      registerId: session.registerId,
      registerName: register.name,
      locationId: register.locationId,
      locationName: "",
      userName: "",
      terminalId: session.terminalId,
      terminalName: null,
      status: "open",
      openingCash: roundMoney(reopenCash),
      expectedCash: roundMoney(reopenCash),
      countedCash: null,
      difference: null,
      notes: session.notes,
      openedAt: session.openedAt,
      closedAt: null,
    }, await getRegisterReconciliationPolicy(businessId, tx));
  });
}

/**
 * Manager confirmation of a cash drop (Phase 1): attests the money reached
 * the safe. Requires cash_register.manage (route); the drop's drawer movement
 * itself was already recorded — this only completes its paper trail.
 */
export async function confirmCashDrop(
  businessId: number,
  confirmedByUserId: number,
  sessionId: number,
  transactionId: number,
  auditCtx: SessionAuditContext = {},
): Promise<{ id: number; confirmedAt: Date }> {
  return db.transaction(async (tx) => {
    const session = await lockRegisterSession(tx, businessId, sessionId, auditCtx.allowedLocationIds);
    const [tx2] = await tx
      .select()
      .from(registerTransactions)
      .where(
        and(
          eq(registerTransactions.id, transactionId),
          eq(registerTransactions.sessionId, sessionId),
          eq(registerTransactions.businessId, businessId),
        ),
      )
      .for("update");
    if (!tx2) {
      throw new NotFoundError("Cash movement not found in this session.");
    }
    if (tx2.type !== "safe_deposit") {
      throw new BadRequestError("Only cash drops (safe deposits) can be confirmed.");
    }
    if (tx2.confirmedAt) {
      throw new ConflictError("This drop is already confirmed.");
    }
    const confirmedAt = new Date();
    await tx
      .update(registerTransactions)
      .set({ confirmedBy: confirmedByUserId, confirmedAt })
      .where(eq(registerTransactions.id, transactionId));

    await recordAuditInTx(tx, {
      businessId,
      actorUserId: confirmedByUserId,
      action: "cash.drop_confirmed",
      locationId: session.locationId,
      entityType: "register_transaction",
      entityId: transactionId,
      actorRole: auditCtx.actorRole ?? null,
      requestId: auditCtx.requestId ?? null,
      metadata: {
        sessionId,
        amount: Number(tx2.amount),
        referenceNo: tx2.referenceNo,
        recipientUserId: tx2.recipientUserId,
      },
    });
    return { id: transactionId, confirmedAt };
  });
}

/** The business's denomination sheet, or the default set when unconfigured. */
export async function getDenominationConfig(
  businessId: number,
): Promise<number[]> {
  const [row] = await db
    .select({ denominations: registerDenominationConfigs.denominations })
    .from(registerDenominationConfigs)
    .where(eq(registerDenominationConfigs.businessId, businessId))
    .limit(1);
  return row?.denominations ?? [...DEFAULT_DENOMINATIONS];
}

/** Replaces the business's denomination sheet (validated) and audits it. */
export async function setDenominationConfig(
  businessId: number,
  userId: number,
  denominations: number[],
  auditCtx: { actorRole?: string | null; requestId?: string | null } = {},
): Promise<number[]> {
  if (
    !Array.isArray(denominations) ||
    denominations.length === 0 ||
    denominations.length > 15
  ) {
    throw new BadRequestError(
      "Provide between 1 and 15 denomination values.",
    );
  }
  const seen = new Set<number>();
  for (const value of denominations) {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1_000_000) {
      throw new BadRequestError(
        "Denomination values must be positive numbers up to 1,000,000.",
      );
    }
    if (seen.has(value)) {
      throw new BadRequestError(`Denomination ${value} appears more than once.`);
    }
    seen.add(value);
  }
  const sorted = [...denominations].sort((a, b) => b - a);
  await db
    .insert(registerDenominationConfigs)
    .values({ businessId, denominations: sorted })
    .onConflictDoUpdate({
      target: registerDenominationConfigs.businessId,
      set: { denominations: sorted, updatedAt: new Date() },
    });
  await recordAudit({
    businessId,
    actorUserId: userId,
    action: "register.denominations_updated",
    entityType: "register_denomination_config",
    entityId: businessId,
    actorRole: auditCtx.actorRole ?? null,
    requestId: auditCtx.requestId ?? null,
    afterState: { denominations: sorted },
  });
  return sorted;
}

/**
 * Phase 1 gate: when pos_settings.require_open_drawer is on, a cash sale is
 * rejected unless the seller (or their terminal) has an open register
 * session at this location. Uses the same attribution lookup as the movement
 * recorder, so "open" means exactly "this cash would land somewhere".
 */
export async function assertOpenDrawerForCashInTx(
  tx: Tx,
  businessId: number,
  userId: number,
  locationId: number,
  terminalId: number | null = null,
): Promise<void> {
  const session = await findOpenSessionForAttribution(
    tx,
    businessId,
    userId,
    locationId,
    terminalId,
  );
  if (!session) {
    throw new ConflictError(
      "This business requires an open register session before accepting cash. Open your drawer first.",
    );
  }
}

/**
 * Auto-records the cash portion of a sale into an open register session
 * (same transaction as the sale — atomic). Attribution preference: the
 * session bound to the sale's TERMINAL (the drawer the money physically
 * landed in, even when another cashier opened it), then the seller's own
 * open session at this location. No-op when neither exists or cash is zero.
 */
export async function recordCashSaleInTx(
  tx: Tx,
  businessId: number,
  userId: number,
  locationId: number,
  cashAmount: number,
  saleId: number,
  terminalId: number | null = null,
): Promise<void> {
  if (cashAmount <= 0) return;
  const session = await findOpenSessionForAttribution(
    tx,
    businessId,
    userId,
    locationId,
    terminalId,
  );
  if (!session) {
    // Phase 1 (audit finding): cash changed hands with no open drawer — the
    // movement cannot be recorded, so leave an honest audit row instead of
    // silently dropping it. require_open_drawer (pos_settings) can reject
    // this situation outright for businesses that opt in.
    await recordAuditInTx(tx, {
      businessId,
      actorUserId: userId,
      action: "cash.unattributed",
      entityType: "sale",
      entityId: saleId,
      locationId,
      metadata: {
        cashAmount: roundMoney(cashAmount),
        terminalId,
        reason: "no_open_register_session",
      },
    });
    return;
  }
  await tx.insert(registerTransactions).values({
    businessId,
    sessionId: session.id,
    userId,
    type: "sale",
    amount: roundMoney(cashAmount),
    referenceType: "sale",
    referenceId: saleId,
  });
}

/**
 * Auto-records a counter cash refund into the refunding user's open register
 * session (same transaction as the refund — atomic). The drawer physically
 * pays the customer, so expected cash must decrease. No-op when the actor
 * has no open session at the sale's location — consistent with cash-sale
 * attribution.
 */
export async function recordCashRefundInTx(
  tx: Tx,
  businessId: number,
  userId: number | null,
  locationId: number | null,
  cashAmount: number,
  refundId: number,
  terminalId: number | null = null,
  referenceType: "sale_refund" | "sale_delivery_fee_refund" | "steadfast_cod_refund" = "sale_refund",
): Promise<void> {
  if (cashAmount <= 0 || userId === null || locationId === null) return;
  const session = await findOpenSessionForAttribution(
    tx,
    businessId,
    userId,
    locationId,
    terminalId,
  );
  if (!session) return;
  await tx.insert(registerTransactions).values({
    businessId,
    sessionId: session.id,
    userId,
    type: "cash_refund",
    amount: roundMoney(cashAmount),
    referenceType,
    referenceId: refundId,
  });
}

export async function recordSteadfastCodCashReturnInTx(
  tx: Tx,
  input: { businessId: number; sessionId: number; userId: number; recoveryId: number; amount: number },
) {
  await tx.insert(registerTransactions).values({
    businessId: input.businessId, sessionId: input.sessionId, userId: input.userId,
    type: "cash_in", amount: roundMoney(input.amount),
    referenceType: "steadfast_cod_refund_recovery", referenceId: input.recoveryId,
  });
}

/**
 * P3 Phase 3 (E1-003): the cash portion of a VOIDED sale leaves the drawer
 * — same attribution rules as refunds (no-op without an open session; the
 * GL still reverses via reverseEntry). The reference unique index
 * (referenceType 'sale_cancel', referenceId saleId) makes retries
 * idempotent.
 */
export async function recordSaleVoidCashOutInTx(
  tx: Tx,
  businessId: number,
  userId: number | null,
  locationId: number | null,
  cashAmount: number,
  saleId: number,
  terminalId: number | null = null,
): Promise<void> {
  if (cashAmount <= 0 || userId === null || locationId === null) return;
  const session = await findOpenSessionForAttribution(
    tx,
    businessId,
    userId,
    locationId,
    terminalId,
  );
  if (!session) return;
  await tx.insert(registerTransactions).values({
    businessId,
    sessionId: session.id,
    userId,
    type: "cash_out",
    amount: roundMoney(cashAmount),
    referenceType: "sale_cancel",
    referenceId: saleId,
  });
}

/**
 * Auto-records a cash due collection (customer invoice payment taken at the
 * counter) into the collector's open register session — same transaction as
 * the payment row. The source record is the sale_payment itself; the
 * reference unique index makes retries idempotent.
 */
export async function recordDueCollectionInTx(
  tx: Tx,
  businessId: number,
  userId: number | null,
  locationId: number | null,
  cashAmount: number,
  paymentId: number,
  terminalId: number | null = null,
  onlineOrderId?: number,
): Promise<void> {
  if (cashAmount <= 0 || userId === null || locationId === null) return;
  const session = await findOpenSessionForAttribution(
    tx,
    businessId,
    userId,
    locationId,
    terminalId,
  );
  if (!session) {
    if (onlineOrderId !== undefined) {
      // A courier settlement or an automated gateway capture never enters this path.
      const [business] = await tx.select({ mode: businesses.mode }).from(businesses)
        .where(eq(businesses.id, businessId));
      if (business?.mode === "online_only") return;
      if (await getRequireOpenDrawer(businessId, tx)) {
        throw new ConflictError("Open a register at the order branch before collecting cash.");
      }
      await recordAuditInTx(tx, {
        businessId, actorUserId: userId, action: "cash.unattributed",
        entityType: "sale", entityId: onlineOrderId, locationId,
        metadata: { cashAmount: roundMoney(cashAmount), paymentId, reason: "no_open_register_session" },
      });
    }
    return;
  }
  await tx.insert(registerTransactions).values({
    businessId,
    sessionId: session.id,
    userId,
    type: "cash_in",
    amount: roundMoney(cashAmount),
    referenceType: "sale_payment",
    referenceId: paymentId,
  });
}

/**
 * Cash taken for a PAID gift-card issuance lands in the issuer's open
 * register session (same attribution rules as due collections; no-op when
 * no drawer is open — the GL entry still records the money). The source
 * record is the gift card itself; the reference unique index makes retries
 * idempotent.
 */
export async function recordGiftCardIssueCashInTx(
  tx: Tx,
  businessId: number,
  userId: number | null,
  locationId: number | null,
  cashAmount: number,
  giftCardId: number,
): Promise<void> {
  if (cashAmount <= 0 || userId === null || locationId === null) return;
  const session = await findOpenSessionForAttribution(
    tx,
    businessId,
    userId,
    locationId,
  );
  if (!session) return;
  await tx.insert(registerTransactions).values({
    businessId,
    sessionId: session.id,
    userId,
    type: "cash_in",
    amount: roundMoney(cashAmount),
    referenceType: "gift_card_issue",
    referenceId: giftCardId,
  });
}

/**
 * P3 Phase 1 (F3): cash taken for a gift-card RELOAD lands in the seller's
 * open register session — same attribution rules as paid issuance (no-op
 * when no drawer is open; the GL entry still records the money). The source
 * record is the reload's gift_card_transactions row (NOT the card id — the
 * journal would collide with issuance's source key); the reference unique
 * index makes retries idempotent.
 */
export async function recordGiftCardReloadCashInTx(
  tx: Tx,
  businessId: number,
  userId: number | null,
  locationId: number | null,
  cashAmount: number,
  reloadTransactionId: number,
): Promise<void> {
  if (cashAmount <= 0 || userId === null || locationId === null) return;
  const session = await findOpenSessionForAttribution(
    tx,
    businessId,
    userId,
    locationId,
  );
  if (!session) return;
  await tx.insert(registerTransactions).values({
    businessId,
    sessionId: session.id,
    userId,
    type: "cash_in",
    amount: roundMoney(cashAmount),
    referenceType: "gift_card_reload",
    referenceId: reloadTransactionId,
  });
}

/**
 * The actor's open session — or, when the request came from a bound
 * terminal, that terminal's open session (the drawer the cash physically
 * reached, regardless of which cashier opened it). Only sessions whose
 * register sits at the given location qualify (a session opened at another
 * location must never absorb this business's cash). Row-locks the session
 * so concurrent attributions serialize on the drawer.
 */
export async function findOpenSessionForAttribution(
  tx: Tx,
  businessId: number,
  userId: number,
  locationId: number,
  terminalId: number | null = null,
): Promise<{ id: number } | null> {
  // F3-003: registers are a physical-surface feature — an online_only
  // business keeps no drawers. Every drawer auto-attribution (due
  // collections, gift-card issue/reload cash-in, expense settlements,
  // supplier payments) funnels through here, so this single no-op freezes
  // ALL of them instead of a stale pre-existing session quietly absorbing
  // new cash rows. The GL entry still records the money.
  const [business] = await tx
    .select({ mode: businesses.mode })
    .from(businesses)
    .where(eq(businesses.id, businessId));
  if (business?.mode === "online_only") return null;
  if (terminalId !== null) {
    const [terminalSession] = await tx
      .select({
        id: registerSessions.id,
        registerLocationId: registers.locationId,
      })
      .from(registerSessions)
      .innerJoin(
        registers,
        eq(registers.id, registerSessions.registerId),
      )
      .where(
        and(
          eq(registerSessions.businessId, businessId),
          eq(registerSessions.terminalId, terminalId),
          eq(registerSessions.status, "open"),
        ),
      )
      .for("update", { of: registerSessions });
    if (terminalSession && terminalSession.registerLocationId === locationId) {
      return { id: terminalSession.id };
    }
    // Never post this counter’s cash to the cashier’s other till.
    return null;
  }
  const [session, another] = await tx
    .select({
      id: registerSessions.id,
      registerLocationId: registers.locationId,
    })
    .from(registerSessions)
    .innerJoin(
      registers,
      eq(registers.id, registerSessions.registerId),
    )
    .where(
      and(
        eq(registerSessions.businessId, businessId),
        eq(registerSessions.userId, userId),
        eq(registers.locationId, locationId),
        eq(registerSessions.status, "open"),
      ),
    )
    .for("update", { of: registerSessions });
  if (another || !session || session.registerLocationId !== locationId) {
    return null;
  }
  return { id: session.id };
}

// ----------------------------------------------------
// REGISTER SESSION REPORT (Phase 5)
// ----------------------------------------------------

export interface RegisterSessionReportRow {
  sessionId: number;
  registerName: string;
  locationName: string;
  userName: string;
  status: string;
  openingCash: number;
  expectedCash: number;
  countedCash: number | null;
  difference: number | null;
  cashSales: number;
  cashIn: number;
  cashOut: number;
  cashRefunds: number;
  safeWithdrawals: number;
  safeDeposits: number;
  adjustmentsIn: number;
  adjustmentsOut: number;
  openedAt: Date | null;
  closedAt: Date | null;
}

/**
 * Register shift summaries for a period (closed sessions by close date, plus
 * still-open sessions for live views). Totals aggregate the variance — the
 * over/short money the business cares about.
 */
export async function getRegisterSessionReport(
  businessId: number,
  from: string,
  to: string,
  allowedLocations: number[] | null = null,
): Promise<{
  rows: RegisterSessionReportRow[];
  totals: {
    sessionCount: number;
    expectedCash: number;
    countedCash: number;
    difference: number;
    shortage: number;
    overage: number;
    varianceCount: number;
    cashSales: number;
    cashRefunds: number;
  };
}> {
  const policy = await getRegisterReconciliationPolicy(businessId);
  const rows = await sessionBaseQuery()
    .where(
      and(
        eq(registerSessions.businessId, businessId),
        allowedLocations ? inArray(registers.locationId, allowedLocations) : undefined,
        policy?.blindClose ? eq(registerSessions.status, "closed") : undefined,
        sql`(
          (${registerSessions.status} = 'closed' AND ${registerSessions.closedAt} >= (${from}::timestamp AT TIME ZONE 'UTC')
            AND ${registerSessions.closedAt} <= (${to}::timestamp AT TIME ZONE 'UTC'))
          OR ${registerSessions.status} = 'open'
        )`,
      ),
    )
    .orderBy(desc(registerSessions.id))
    .limit(500);

  const movementTotals = await db
    .select({
      sessionId: registerTransactions.sessionId,
      type: registerTransactions.type,
      total: sql<string>`COALESCE(SUM(${registerTransactions.amount}), 0)`,
    })
    .from(registerTransactions)
    .innerJoin(registerSessions, and(
      eq(registerSessions.id, registerTransactions.sessionId), eq(registerSessions.businessId, registerTransactions.businessId),
    ))
    .where(and(eq(registerTransactions.businessId, businessId),
      inArray(registerTransactions.sessionId, rows.map((row) => row.id)),
      or(isNull(registerSessions.reopenedAt), gt(registerTransactions.createdAt, registerSessions.reopenedAt))))
    .groupBy(registerTransactions.sessionId, registerTransactions.type);
  const movementsBySession = new Map<
    number,
    {
      sales: number;
      cashIn: number;
      cashOut: number;
      cashRefunds: number;
      safeWithdrawals: number;
      safeDeposits: number;
      adjustmentsIn: number;
      adjustmentsOut: number;
    }
  >();
  for (const row of movementTotals) {
    const entry = movementsBySession.get(row.sessionId) ?? {
      sales: 0,
      cashIn: 0,
      cashOut: 0,
      cashRefunds: 0,
      safeWithdrawals: 0,
      safeDeposits: 0,
      adjustmentsIn: 0,
      adjustmentsOut: 0,
    };
    const total = Number(row.total);
    switch (row.type) {
      case "sale":
        entry.sales = total;
        break;
      case "cash_in":
        entry.cashIn = total;
        break;
      case "cash_out":
        entry.cashOut = total;
        break;
      case "cash_refund":
        entry.cashRefunds = total;
        break;
      case "safe_withdrawal":
        entry.safeWithdrawals = total;
        break;
      case "safe_deposit":
        entry.safeDeposits = total;
        break;
      case "adjustment_in":
        entry.adjustmentsIn = total;
        break;
      case "adjustment_out":
        entry.adjustmentsOut = total;
        break;
    }
    movementsBySession.set(row.sessionId, entry);
  }

  const reportRows: RegisterSessionReportRow[] = rows.map((row) => {
    const movements = movementsBySession.get(row.id) ?? {
      sales: 0,
      cashIn: 0,
      cashOut: 0,
      cashRefunds: 0,
      safeWithdrawals: 0,
      safeDeposits: 0,
      adjustmentsIn: 0,
      adjustmentsOut: 0,
    };
    return {
      sessionId: row.id,
      registerName: row.registerName,
      locationName: row.locationName,
      userName: row.userName,
      status: row.status,
      openingCash: Number(row.openingCash),
      expectedCash: row.status === "closed" ? Number(row.expectedCash ?? 0) : roundMoney(
        Number(row.openingCash) + movements.sales + movements.cashIn + movements.safeWithdrawals + movements.adjustmentsIn
          - movements.cashOut - movements.cashRefunds - movements.safeDeposits - movements.adjustmentsOut,
      ),
      countedCash: row.countedCash === null ? null : Number(row.countedCash),
      difference: row.difference === null ? null : Number(row.difference),
      cashSales: movements.sales,
      cashIn: movements.cashIn,
      cashOut: movements.cashOut,
      cashRefunds: movements.cashRefunds,
      safeWithdrawals: movements.safeWithdrawals,
      safeDeposits: movements.safeDeposits,
      adjustmentsIn: movements.adjustmentsIn,
      adjustmentsOut: movements.adjustmentsOut,
      openedAt: row.openedAt,
      closedAt: row.closedAt,
    };
  });

  const totals = reportRows.reduce(
    (acc, row) => ({
      sessionCount: acc.sessionCount + 1,
      expectedCash: acc.expectedCash + (row.status === "closed" ? row.expectedCash : 0),
      countedCash: acc.countedCash + (row.countedCash ?? 0),
      difference: roundMoney(acc.difference + (row.difference ?? 0)),
      shortage: roundMoney(acc.shortage + Math.max(0, -(row.difference ?? 0))),
      overage: roundMoney(acc.overage + Math.max(0, row.difference ?? 0)),
      varianceCount: acc.varianceCount + Number(!!row.difference),
      cashSales: acc.cashSales + (row.status === "closed" ? row.cashSales : 0),
      cashRefunds: acc.cashRefunds + (row.status === "closed" ? row.cashRefunds : 0),
    }),
    { sessionCount: 0, expectedCash: 0, countedCash: 0, difference: 0, shortage: 0, overage: 0, varianceCount: 0, cashSales: 0, cashRefunds: 0 },
  );

  return { rows: reportRows, totals };
}

/**
 * D3-003: cash SUPPLIER payments move the drawer like expenses do. The
 * paying user's OPEN session at the payment's location is attributed
 * (best-effort: no open drawer → GL-only, no movement — same documented
 * trade-off as the void cash-out). Non-cash methods never touch a drawer.
 */
export async function recordPurchasePaymentCashOutInTx(
  tx: Tx,
  params: {
    businessId: number;
    userId: number;
    amount: number;
    paymentId: number;
    purchaseId: number;
    locationId: number | null;
    method: string;
  },
): Promise<void> {
  if (params.method !== "cash" || params.amount <= 0) return;
  if (params.locationId == null) return;
  // Same attribution rules (and F3-003 online_only no-op) as every other
  // drawer auto-attribution.
  const session = await findOpenSessionForAttribution(
    tx,
    params.businessId,
    params.userId,
    params.locationId,
  );
  if (!session) return;
  await tx.insert(registerTransactions).values({
    businessId: params.businessId,
    sessionId: session.id,
    userId: params.userId,
    type: "cash_out",
    amount: roundMoney(params.amount),
    referenceType: "purchase_payment",
    referenceId: params.paymentId,
    note: `Supplier payment (purchase #${params.purchaseId})`,
  });
}

export async function recordSupplierAdvanceCashInTx(tx: Tx, params: {
  businessId: number; userId: number; locationId: number; amount: number; advanceId: number; reversal: boolean;
}) {
  const session = await findOpenSessionForAttribution(tx, params.businessId, params.userId, params.locationId);
  if (!session) return;
  await tx.insert(registerTransactions).values({
    businessId: params.businessId, sessionId: session.id, userId: params.userId,
    type: params.reversal ? "cash_in" : "cash_out", amount: params.amount,
    referenceType: params.reversal ? "supplier_advance_reversal" : "supplier_advance", referenceId: params.advanceId,
    note: params.reversal ? "Supplier advance recovered" : "Supplier advance paid",
  });
}
