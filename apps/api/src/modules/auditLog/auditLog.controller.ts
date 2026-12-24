import type { Request, Response } from "express";
import { z } from "zod";
import { getBusinessId } from "../../middleware/business.js";
import { getAssignedLocationScope } from "../../middleware/location.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { stripCostData } from "../../rbac/sanitize.js";
import { BadRequestError } from "../../utils/handleError.js";
import { recordAuditInTx } from "../../services/audit.js";
import { db } from "../../db/schema/index.js";
import { sendSafeError } from "../../utils/safeError.js";
import { safeCsvCell } from "../../utils/csv.js";
import { describeRule, listRuleDefinitions, previewSettings } from "../lossPrevention/rules.js";
import { previewDetectionRule } from "../lossPrevention/preview.service.js";
import { employeeExceptionQuery, listEmployeeExceptions } from "../lossPrevention/employeeExceptions.service.js";
import {
  exportAuditLog,
  listAuditLog,
  salesExceptionTypes,
  summarizeSalesExceptions,
  type AuditLogFilters,
} from "./auditLog.service.js";

const isoDate = /^\d{4}-\d{2}-\d{2}$/;

const filterSchema = z.object({
  auditEventId: z.coerce.number().int().min(1).max(2147483647).optional(),
  action: z.string().trim().max(80).optional(),
  actionPrefix: z.string().trim().max(80).optional(),
  entityType: z.string().trim().max(40).optional(),
  entityId: z.coerce.number().int().positive().optional(),
  actorUserId: z.coerce.number().int().positive().optional(),
  locationId: z.coerce.number().int().positive().optional(),
  from: z.string().regex(isoDate).optional(),
  to: z.string().regex(isoDate).optional(),
});

async function filtersFromQuery(req: Request): Promise<AuditLogFilters> {
  const parsed = filterSchema.safeParse(req.query);
  if (!parsed.success) {
    const flat = parsed.error.flatten().fieldErrors;
    const first = Object.values(flat)[0]?.[0];
    throw new BadRequestError(first ?? "Invalid audit filters.");
  }
  const v = parsed.data;
  return {
    allowedLocationIds: await getAssignedLocationScope(req),
    auditEventId: v.auditEventId,
    includeDetectionHistory: callerHasPermission(req, "*"),
    action: v.action,
    actionPrefix: v.actionPrefix,
    entityType: v.entityType,
    entityId: v.entityId,
    actorUserId: v.actorUserId,
    locationId: v.locationId,
    from: v.from,
    to: v.to,
    limit: req.query.limit ? Number(req.query.limit) : undefined,
    offset: req.query.offset ? Number(req.query.offset) : undefined,
  };
}

export async function getAuditLog(req: Request, res: Response) {
  try {
    const data = await listAuditLog(getBusinessId(req), await filtersFromQuery(req));
    if (!callerHasPermission(req, "products.view_cost")) data.rows = data.rows.map(redactCosts);
    res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    sendSafeError(res, err, "Unable to load the audit log.");
  }
}

function redactCosts<T extends { metadata: unknown; beforeState: unknown; afterState: unknown }>(row: T): T {
  return { ...row, metadata: stripCostData(row.metadata), beforeState: stripCostData(row.beforeState), afterState: stripCostData(row.afterState) };
}

export async function getSalesExceptionSummary(req: Request, res: Response) {
  try {
    const filters = z.object({
      event: z.enum(salesExceptionTypes),
      days: z.coerce.number().int().min(1).max(90).default(7),
      minimum: z.coerce.number().int().min(1).max(1000).default(3),
    }).safeParse(req.query);
    if (!filters.success) throw new BadRequestError("Invalid sales exception filters.");
    const data = await summarizeSalesExceptions(getBusinessId(req), await getAssignedLocationScope(req), filters.data);
    res.json({ data });
  } catch (error) {
    sendSafeError(res, error, "Unable to load sales exceptions.");
  }
}

export function getDetectionRules(req: Request, res: Response) {
  res.json({ data: listRuleDefinitions((permission) => callerHasPermission(req, permission)) });
}

export async function getEmployeeExceptions(req: Request, res: Response) {
  try {
    const filters = employeeExceptionQuery.safeParse(req.query);
    if (!filters.success) throw new BadRequestError("Invalid employee exception filters.");
    const data = await listEmployeeExceptions(getBusinessId(req), await getAssignedLocationScope(req), filters.data);
    res.setHeader("Cache-Control", "private, no-store");
    return res.json({ data });
  } catch (error) {
    return sendSafeError(res, error, "Unable to load employee exceptions.");
  }
}

export async function previewDetection(req: Request, res: Response) {
  try {
    const parsed = previewSettings.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "Invalid detection preview settings.", errors: parsed.error.flatten() });
    if (!callerHasPermission(req, describeRule(parsed.data.ruleId).permission)) {
      return res.status(403).json({ message: "You do not have permission to review this rule's evidence." });
    }
    const data = await previewDetectionRule(getBusinessId(req), await getAssignedLocationScope(req), parsed.data);
    return res.json({ data });
  } catch (error) {
    return sendSafeError(res, error, "Unable to preview the detection rule.");
  }
}

export async function getAuditLogExport(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const filters = await filtersFromQuery(req);
    const records = await exportAuditLog(businessId, filters);
    const rows = callerHasPermission(req, "products.view_cost") ? records : records.map(redactCosts);
    const header = [
      "id",
      "timestamp",
      "action",
      "entity_type",
      "entity_id",
      "actor_user_id",
      "actor_name",
      "actor_role",
      "location_id",
      "location_name",
      "request_id",
      "actor_membership_id",
      "event_source",
      "approval_id",
      "details",
      "before",
      "after",
    ];
    const lines = [
      header.map((h) => safeCsvCell(h)).join(","),
      ...rows.map((r) =>
        [
          r.id,
          r.createdAt?.toISOString() ?? "",
          r.action,
          r.entityType,
          r.entityId ?? "",
          r.actorUserId ?? "",
          r.actorName ?? "",
          r.actorRole ?? "",
          r.locationId ?? "",
          r.locationName ?? "",
          r.requestId ?? "",
          r.actorMembershipId ?? "",
          r.eventSource ?? "",
          r.approvalId ?? "",
          JSON.stringify(r.metadata ?? {}),
          r.beforeState ? JSON.stringify(r.beforeState) : "",
          r.afterState ? JSON.stringify(r.afterState) : "",
        ]
          .map((cell) => safeCsvCell(cell))
          .join(","),
      ),
    ];
    await recordAuditInTx(db, {
      businessId,
      actorUserId: req.user!.id,
      actorRole: req.membership?.roleName ?? null,
      action: "audit.export",
      entityType: "audit_log",
      metadata: { rowCount: rows.length },
    });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="audit-log-${new Date().toISOString().slice(0, 10)}.csv"`,
    );
    res.send(`\uFEFF${lines.join("\r\n")}`);
  } catch (err: unknown) {
    sendSafeError(res, err, "Unable to export the audit log.");
  }
}
