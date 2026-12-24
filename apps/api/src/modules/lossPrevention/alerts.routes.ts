import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { requireAuth } from "../../middleware/auth.js";
import { getBusinessId, requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { getAssignedLocationScope } from "../../middleware/location.js";
import { callerHasPermission, requirePermission } from "../../middleware/permissions.js";
import { BadRequestError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { listRuleDefinitions, ruleIds } from "./rules.js";
import {
  alertActionInput, alertsQuery, getPreventionAlert, listDetectionConfigurations, listPreventionAlerts,
  listPreventionReviewers, reviewPreventionAlert, ruleUpdateInput, saveDetectionConfiguration, type Access,
} from "./alerts.service.js";

const router = Router();
const read = [requireAuth, requireBusinessContext(), requirePermission("audit.view")] as const;
const configure = [...read, requireFullAccess, requirePermission("settings.edit")] as const;
const review = [...read, requireFullAccess, requirePermission("loss_prevention.review")] as const;
const route = "/api/loss-prevention";
const alertId = z.coerce.number().int().positive().max(2_147_483_647);

function input<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequestError(result.error.issues[0]?.message ?? "Invalid detection settings.");
  return result.data;
}

function handler(operation: (req: Request, scope: Access) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try {
      const scope = { businessId: getBusinessId(req), actorId: req.user!.id, locationIds: await getAssignedLocationScope(req),
        ruleKeys: listRuleDefinitions((permission) => callerHasPermission(req, permission)).map(({ id }) => id) };
      return res.json({ data: await operation(req, scope) });
    } catch (error) {
      return sendSafeError(res, error, "Unable to complete the loss prevention request.");
    }
  };
}

router.get(`${route}/rule-configurations`, ...read, requirePermission("settings.edit"), handler((_req, scope) => listDetectionConfigurations(scope)));
router.put(`${route}/rule-configurations/:key`, ...configure, handler((req, scope) =>
  saveDetectionConfiguration(scope, input(z.enum(ruleIds), req.params.key), input(ruleUpdateInput, req.body))));
router.get(`${route}/alerts`, ...read, handler((req, scope) => listPreventionAlerts(scope, input(alertsQuery, req.query))));
router.get(`${route}/alerts/:id`, ...read, handler((req, scope) => getPreventionAlert(scope, input(alertId, req.params.id))));
router.get(`${route}/alerts/:id/reviewers`, ...read, requirePermission("loss_prevention.review"), handler((req, scope) =>
  listPreventionReviewers(scope, input(alertId, req.params.id))));
router.post(`${route}/alerts/:id/actions`, ...review, handler((req, scope) =>
  reviewPreventionAlert(scope, input(alertId, req.params.id), input(alertActionInput, req.body))));
export default router;
