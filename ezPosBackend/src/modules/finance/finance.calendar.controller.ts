import type { Request, Response } from "express";
import { z } from "zod";
import { getBusinessId } from "../../middleware/business.js";
import { getAssignedLocationScope } from "../../middleware/location.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { BadRequestError, ForbiddenError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { calendarKinds, getFinancialCalendar, linkRecurringExpense, setCalendarDueDate } from "./finance.calendar.service.js";

const idSchema = z.coerce.number().int().positive().max(2_147_483_647);
const filters = z.object({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  kind: z.enum(calendarKinds).optional(),
  locationId: idSchema.optional(),
  paymentAccountId: idSchema.optional(),
}).refine(({ from, to }) => Boolean(from) === Boolean(to), "Provide both dates.");
const scheduleParams = z.object({ kind: z.enum(["receivable", "payroll", "settlement"]), id: idSchema });
const scheduleBody = z.strictObject({ dueDate: z.iso.date().nullable(), evidence: z.string().trim().min(3).max(500) });
const schedulePermission = { receivable: "customers.edit", payroll: "payroll.process", settlement: "finance.reconcile.manage" };
const expenseLink = z.strictObject({ expenseId: idSchema, occurrence: z.iso.date() });

async function access(req: Request) {
  return {
    businessId: getBusinessId(req),
    allowedLocations: await getAssignedLocationScope(req),
    canReconcile: callerHasPermission(req,"finance.reconcile.manage"),
  };
}

export async function list(req: Request, res: Response) {
  try {
    const parsed = filters.safeParse(req.query);
    if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? "Invalid calendar filters.");
    const context = await access(req);
    res.json({
      ...await getFinancialCalendar(context, parsed.data),
      canOpenPayroll: context.allowedLocations === null && callerHasPermission(req, "payroll.view"),
      editable: {
        receivable: callerHasPermission(req, schedulePermission.receivable),
        payroll: context.allowedLocations === null && callerHasPermission(req, schedulePermission.payroll),
        settlement: context.allowedLocations === null && context.canReconcile,
        recurrence: callerHasPermission(req, "expenses.edit"),
      },
    });
  } catch (error) {
    sendSafeError(res, error, "Failed to load the financial calendar.");
  }
}

export async function reconcileExpense(req: Request, res: Response) {
  try {
    const templateId = idSchema.safeParse(req.params.id);
    const parsed = expenseLink.safeParse(req.body);
    if (!templateId.success || !parsed.success) throw new BadRequestError("Choose a template, expense and occurrence date.");
    res.json(await linkRecurringExpense(await access(req), req.user!.id, templateId.data,
      parsed.data.expenseId, parsed.data.occurrence));
  } catch (error) {
    sendSafeError(res, error, "Failed to link the recurring expense.");
  }
}

export async function schedule(req: Request, res: Response) {
  try {
    const parsed = scheduleParams.safeParse(req.params);
    const body = scheduleBody.safeParse(req.body);
    if (!parsed.success || !body.success) throw new BadRequestError("Choose a supported event, date and evidence reference.");
    const { kind, id } = parsed.data;
    if (!callerHasPermission(req, schedulePermission[kind])) throw new ForbiddenError("You do not have permission to schedule this event.");
    res.json(await setCalendarDueDate(await access(req), req.user!.id, kind, id, body.data));
  } catch (error) {
    sendSafeError(res, error, "Failed to save the calendar date.");
  }
}
