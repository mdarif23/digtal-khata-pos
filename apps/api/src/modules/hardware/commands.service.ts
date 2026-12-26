import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import {
  hardwareCommands,
  posTerminals,
} from "../../db/schema/posTerminals.js";
import { env } from "../../config/env.js";
import { salePayments } from "../../db/schema/salePayments.js";
import { sales } from "../../db/schema/sales.js";
import { recordAuditInTx } from "../../services/audit.js";
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from "../../utils/handleError.js";
import {
  getTerminal,
  toCommandView,
  type HardwareCommandView,
} from "./terminals.service.js";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Tx = typeof db | Transaction;

/** Drawer kicks are immediate-need: unclaimed commands die fast. */
export const COMMAND_TTL_MS = 15_000;
const COMMAND_TTL_MIN_MS = 5_000;
const COMMAND_TTL_MAX_MS = 60_000;

/**
 * Bridge acks progress a command one way. `unknown_outcome` is a swept or
 * bridge-reported limbo that a later true outcome may still correct;
 * completed/failed/expired are immutable. No retry ever re-arms a drawer
 * kick — a new kick is a new explicit command.
 */
const ACK_TRANSITIONS: Record<string, string[]> = {
  received: ["validated", "failed", "unknown_outcome"],
  validated: ["executing", "failed", "unknown_outcome"],
  executing: ["completed", "failed", "unknown_outcome"],
  unknown_outcome: ["completed", "failed"],
};

export function canAck(from: string, to: string): boolean {
  return (ACK_TRANSITIONS[from] ?? []).includes(to);
}

export async function assertExecutableTerminal(
  tx: Tx,
  businessId: number,
  terminalId: number,
): Promise<typeof posTerminals.$inferSelect> {
  const [terminal] = await tx
    .select()
    .from(posTerminals)
    .where(
      and(
        eq(posTerminals.id, terminalId),
        eq(posTerminals.businessId, businessId),
      ),
    )
    .for("update");
  if (!terminal) {
    throw new NotFoundError("Terminal not found.");
  }
  if (terminal.isSyncAgent || (terminal.credentialExpiresAt && terminal.credentialExpiresAt.getTime() <= Date.now())) {
    throw new BadRequestError("An active hardware bridge is required.");
  }
  if (terminal.status !== "active") {
    throw new BadRequestError("This terminal is deactivated.");
  }
  if (terminal.secretHash === null) {
    throw new BadRequestError(
      "This terminal has not been paired with a hardware bridge yet.",
    );
  }
  return terminal;
}

export interface CreateCommandInput {
  businessId: number;
  requesterId: number | null;
  terminalId: number;
  locationId: number;
  type: "drawer_open";
  saleId?: number | null;
  reason?: string | null;
  ttlMs?: number;
  requestId?: string;
  counterId?:number|null;
}

/** Authors a targeted hardware command. */
export async function createCommand(
  input: CreateCommandInput,
): Promise<HardwareCommandView> {
  if (env.drawerPaused) throw new ConflictError("Drawer commands are paused. Contact your manager.");
  const ttl = Math.min(
    Math.max(input.ttlMs ?? COMMAND_TTL_MS, COMMAND_TTL_MIN_MS),
    COMMAND_TTL_MAX_MS,
  );
  const command = await db.transaction(async (tx) => {
    const terminal = await assertExecutableTerminal(
      tx,
      input.businessId,
      input.terminalId,
    );
    // A command must target a terminal in the caller's own location — the
    // drawer you kick is the drawer you are standing at.
    if (terminal.locationId !== input.locationId) {
      throw new NotFoundError("Terminal not found.");
    }

    const requestId=input.requestId ?? crypto.randomUUID();
    if(!input.requesterId || (input.counterId!=null && input.counterId!==terminal.id))
      throw new BadRequestError("Choose the drawer assigned to this counter.");
    if(input.saleId==null && (!input.reason?.trim() || input.reason.trim().length<4 || input.reason.trim()==="manual"))
      throw new BadRequestError("Provide the reason for opening the drawer.");
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${requestId},0))`);
    const prior=await tx.execute(sql`SELECT * FROM drawer_requests WHERE business_id=${input.businessId} AND request_id=${requestId}`);
    const previous=prior.rows[0];
    if(previous){
      if(previous.requester_id!==input.requesterId || previous.terminal_id!==input.terminalId ||
          previous.location_id!==input.locationId || previous.sale_id!==(input.saleId??null) ||
          previous.reason!==(input.reason?.trim()??null)) throw new ConflictError("Drawer request already used.");
      await sweepCommands(tx, terminal.id);
      const [saved]=await tx.select().from(hardwareCommands).where(eq(hardwareCommands.id,Number(previous.command_id)));
      if(!saved) throw new ConflictError("Verify drawer history.");
      return saved;
    }
    let approver:number|null=null;
    if(input.saleId==null && process.env.EZPOS_DRAWER_SECOND_APPROVER==="true"){
      const approval=await tx.execute(sql`UPDATE drawer_approvals SET consumed_at=clock_timestamp()
        WHERE request_id=${requestId} AND business_id=${input.businessId} AND location_id=${input.locationId}
        AND requester_id=${input.requesterId} AND terminal_id=${terminal.id} AND reason=${input.reason?.trim()}
        AND expires_at>clock_timestamp() AND consumed_at IS NULL AND approver_id IS NOT NULL RETURNING approver_id`);
      if(!approval.rowCount)throw new ConflictError("A different manager must approve this drawer request.");
      approver=Number(approval.rows[0]!.approver_id);
    }
    let shift:number|null=null;
    let register:number|null=null;
    let saleId: number | null = null;
    if (input.saleId !== undefined && input.saleId !== null) {
      const [sale] = await tx
        .select({ id: sales.id, locationId: sales.locationId, status: sales.status, terminalId: sales.terminalId })
        .from(sales)
        .where(
          and(eq(sales.id, input.saleId), eq(sales.businessId, input.businessId)),
        ).for("update");
      if (!sale) {
        throw new NotFoundError("Sale not found.");
      }
      if (sale.locationId === null || sale.locationId !== terminal.locationId) {
        throw new BadRequestError(
          "The drawer command must target the sale's own location terminal.",
        );
      }
      if (sale.status !== "completed" || (sale.terminalId !== null && sale.terminalId !== input.terminalId)) {
        throw new BadRequestError("Use a completed cash sale from this counter.");
      }
      const eligibility=await tx.execute(sql`SELECT a.shift_id,a.register_id FROM accepted_receipts a
        JOIN register_sessions rs ON rs.business_id=a.business_id AND rs.id=a.shift_id AND rs.register_id=a.register_id
        JOIN sales s ON s.business_id=a.business_id AND s.id=a.sale_id
        WHERE a.business_id=${input.businessId} AND a.location_id=${input.locationId} AND a.sale_id=${sale.id}
          AND a.cashier_id=${input.requesterId} AND a.counter_id=${terminal.id} AND s.channel='pos'
          AND rs.status='open' AND rs.user_id=a.cashier_id AND rs.terminal_id=a.counter_id
          AND a.created_at>=clock_timestamp()-interval '90 seconds'
          AND EXISTS(SELECT FROM jsonb_array_elements(a.facts->'payments') p
            WHERE p->>'method'='cash' AND (p->>'amount')::numeric>0) FOR SHARE OF rs`);
      const session=eligibility.rows[0];
      if(!session || input.counterId!==terminal.id)
        throw new BadRequestError("Use a recent cash sale from your active register shift on this counter.");
      shift=Number(session.shift_id);
      register=Number(session.register_id);
      const [cash] = await tx.select({ id: salePayments.id }).from(salePayments).where(and(
        eq(salePayments.businessId, input.businessId), eq(salePayments.saleId, sale.id),
        eq(salePayments.paymentMethod, "cash"), sql`${salePayments.amount} > 0`,
      )).limit(1);
      if (!cash) throw new BadRequestError("This sale has no cash payment.");
      // Locking the sale above serializes simultaneous requests across terminals.
      const [existing] = await tx.select({ id: hardwareCommands.id }).from(hardwareCommands).where(and(
        eq(hardwareCommands.businessId, input.businessId), eq(hardwareCommands.saleId, sale.id),
        eq(hardwareCommands.type, input.type),
      )).limit(1);
      if (existing) throw new ConflictError("Drawer already requested for this sale. Check command history.");
      saleId = sale.id;
    }

    const [row] = await tx
      .insert(hardwareCommands)
      .values({
        businessId: input.businessId,
        terminalId: input.terminalId,
        type: input.type,
        requestedBy: input.requesterId,
        saleId,
        reason: input.reason?.slice(0, 200) ?? null,
        expiresAt: new Date(Date.now() + ttl),
      })
      .returning();
    if (!row) {
      throw new Error("Hardware command insert returned no row.");
    }
    await tx.execute(sql`INSERT INTO drawer_requests(business_id,request_id,requester_id,location_id,terminal_id,command_id,shift_id,register_id,sale_id,reason,approver_id)
      VALUES(${input.businessId},${requestId},${input.requesterId},${input.locationId},${terminal.id},${row.id},${shift},${register},${saleId},${input.reason?.trim()??null},${approver})`);
    await recordAuditInTx(tx, {
      businessId: input.businessId,
      actorUserId: input.requesterId,
      locationId: terminal.locationId,
      action: "hardware.command_created",
      entityType: "hardware_command",
      entityId: row.id,
      metadata: { requestId, approver, shift, register, reason:input.reason, terminalId: input.terminalId, type: input.type, saleId, noSale: saleId === null },
    });
    return row;
  });
  return toCommandView(command);
}

/**
 * Server-side sweep: unclaimed commands past their expiry die. Claimed
 * commands (received/validated/executing) that were never settled fall to
 * unknown_outcome — we cannot know whether the drawer physically opened.
 */
export async function expireStaleCommands(terminalId: number): Promise<void> {
  await db.transaction(tx => sweepCommands(tx, terminalId));
}

// Keep expiry and pixel removal in the same transaction. Even a retry before
// the bridge reconnects must see the original command's current outcome.
export async function sweepCommands(tx: Transaction, terminalId: number): Promise<void> {
  const stale = await tx.execute(sql`
    UPDATE hardware_commands SET
      status = (CASE WHEN status = 'pending' THEN 'expired' ELSE 'unknown_outcome' END)::hardware_command_status,
      settled_at = CASE WHEN status = 'pending' THEN statement_timestamp() ELSE settled_at END
    WHERE terminal_id = ${terminalId} AND expires_at <= statement_timestamp()
      AND status IN ('pending', 'received', 'validated', 'executing')
    RETURNING id, type
  `);
  const prints = stale.rows.filter(row => row.type !== "drawer_open").map(row => Number(row.id));
  if (prints.length) {
    await tx.execute(sql`UPDATE hardware_print_jobs SET bitmap = NULL WHERE command_id IN ${prints}`);
  }
}

/**
 * The bridge claims its pending commands. Claims atomically move them to
 * `received` so a claim can never return the same command twice.
 */
export async function claimPendingCommands(
  terminalId: number,
  limit = 10,
): Promise<HardwareCommandView[]> {
  const claimed = await db.transaction(async (tx) => {
    await sweepCommands(tx, terminalId);
    const pending = await tx
      .select({ id: hardwareCommands.id })
      .from(hardwareCommands)
      .where(
        and(
          eq(hardwareCommands.terminalId, terminalId),
          eq(hardwareCommands.status, "pending"),
          env.drawerPaused ? sql`${hardwareCommands.type}::text <> 'drawer_open'` : undefined,
          sql`${hardwareCommands.expiresAt}>clock_timestamp()`,
        ),
      )
      .orderBy(hardwareCommands.id)
      .limit(Math.min(Math.max(limit, 1), 20))
      .for("update", { skipLocked: true });
    if (pending.length === 0) return [];
    const ids = pending.map((row) => row.id);
    const rows = await tx
      .update(hardwareCommands)
      .set({ status: "received", claimedAt: new Date() })
      .where(inArray(hardwareCommands.id, ids))
      .returning();
    return Promise.all(rows.map(async row => {
      const view = toCommandView(row);
      if (row.type === "drawer_open") return view;
      const job = await tx.execute(sql`SELECT bitmap,copies FROM hardware_print_jobs
        WHERE command_id=${row.id} AND business_id=${row.businessId} FOR UPDATE`);
      await tx.execute(sql`UPDATE hardware_print_jobs SET bitmap=NULL WHERE command_id=${row.id}`);
      return { ...view, print: job.rows[0] };
    }));
  });
  return claimed;
}

export interface AckInput {
  businessId: number;
  terminalId: number;
  commandId: number;
  status: "validated" | "executing" | "completed" | "failed" | "unknown_outcome";
  detail?: Record<string, unknown> | null;
}

/** Records a bridge ack, enforcing the one-way transition state machine. */
export async function ackCommand(input: AckInput): Promise<HardwareCommandView> {
  const settled = ["completed", "failed"] as const;
  const row = await db.transaction(async (tx) => {
    const [command] = await tx
      .select()
      .from(hardwareCommands)
      .where(
        and(
          eq(hardwareCommands.id, input.commandId),
          eq(hardwareCommands.businessId, input.businessId),
        ),
      )
      .for("update");
    if (!command || command.terminalId !== input.terminalId) {
      // Foreign command vs missing one are indistinguishable on purpose.
      throw new NotFoundError("Command not found.");
    }
    // Do not start a stale physical action even if the periodic sweep has
    // not run yet. A late report of an actual outcome remains admissible.
    if ((input.status === "validated" || input.status === "executing") && command.expiresAt.getTime() <= Date.now()) {
      throw new ConflictError("The hardware command has expired.");
    }
    if(input.status==="executing" && command.type==="drawer_open"){
      if(env.drawerPaused) throw new ConflictError("Drawer commands are paused.");
      if(command.saleId!=null){
        const current=await tx.execute(sql`SELECT 1 FROM drawer_requests d
          JOIN sales s ON s.business_id=d.business_id AND s.id=d.sale_id
          JOIN register_sessions r ON r.business_id=d.business_id AND r.id=d.shift_id
          WHERE d.command_id=${command.id} AND s.status='completed' AND r.status='open'
            AND r.terminal_id=d.terminal_id AND r.user_id=d.requester_id FOR SHARE OF r,s`);
        if(!current.rowCount) throw new ConflictError("The sale or cashier shift changed.");
      }
    }
    // A lost final response can be retried without reauthorizing execution.
    if(command.status===input.status && ["completed","failed","unknown_outcome"].includes(input.status)) return command;
    if (!canAck(command.status, input.status)) {
      throw new ConflictError(
        `A ${command.status} command cannot transition to ${input.status}.`,
      );
    }
    const [updated] = await tx
      .update(hardwareCommands)
      .set({
        status: input.status,
        result: input.detail ?? command.result,
        ...(settled.includes(input.status as (typeof settled)[number])
          ? { settledAt: new Date() }
          : {}),
      })
      .where(eq(hardwareCommands.id, command.id))
      .returning();
    if (!updated) {
      throw new Error("Hardware command ack returned no row.");
    }
    if(settled.includes(input.status as (typeof settled)[number])){
      await recordAuditInTx(tx,{
        businessId:input.businessId, actorUserId:null,entityType:"hardware_command",entityId:updated.id,
        action:input.status==="completed"?"hardware.command_completed":"hardware.command_failed",
        metadata:{terminalId:input.terminalId,detail:input.detail??null}
      });
    }
    return updated;
  });
  return toCommandView(row);
}

/** Command status for the POS UI (also sweeps expiry first). */
export async function getCommandStatus(
  businessId: number,
  commandId: number,
  scope: readonly number[] | null,
): Promise<HardwareCommandView> {
  const [terminalRow] = await db
    .select({ terminalId: hardwareCommands.terminalId })
    .from(hardwareCommands)
    .where(
      and(
        eq(hardwareCommands.id, commandId),
        eq(hardwareCommands.businessId, businessId),
      ),
    );
  if (!terminalRow) {
    throw new NotFoundError("Command not found.");
  }
  await getTerminal(businessId, terminalRow.terminalId, scope);
  await expireStaleCommands(terminalRow.terminalId);
  const [row] = await db
    .select()
    .from(hardwareCommands)
    .where(eq(hardwareCommands.id, commandId));
  if (!row) {
    throw new NotFoundError("Command not found.");
  }
  return toCommandView(row);
}
