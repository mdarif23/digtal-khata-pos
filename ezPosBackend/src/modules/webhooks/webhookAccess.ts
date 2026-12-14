import type { Request, RequestHandler } from "express";
import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { getBusinessId } from "../../middleware/business.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { assignedSites } from "../businesses/channelScope.js";

export function webhookScope(req: Request) {
  if (callerHasPermission(req, "*")) return sql`true`;
  const business = getBusinessId(req),
    user = req.user!.id;
  return sql`(webhook_endpoints.integration_id IN (${assignedSites(business, user)}) OR
 (webhook_endpoints.integration_id IS NULL AND webhook_endpoints.location_id IN
 (SELECT location_id FROM user_location_assignments WHERE business_id=${business} AND user_id=${user})))`;
}

export function webhookAccess(action: string): RequestHandler {
  return async (req, res, next) => {
    try {
      const b = getBusinessId(req);
      if (
        !callerHasPermission(req, "webhooks.view") ||
        !callerHasPermission(req, "webhooks." + action)
      ) {
        res.status(403).json({ success: false, message: "Ask the owner for webhook access." });
        return;
      }
      res.set("Cache-Control", "private, no-store");
      if (req.params.endpointId !== undefined) {
        const id = Number(req.params.endpointId);
        if (!Number.isInteger(id) || id < 1 || id > 2147483647) {
          res.status(400).json({ success: false, message: "Choose a valid endpoint." });
          return;
        }
        const result = await db.execute(
          sql`select id from webhook_endpoints where business_id=${b} and id=${id} and ${webhookScope(req)}`,
        );
        if (!result.rowCount) {
          res.status(404).json({ success: false, message: "Endpoint unavailable." });
          return;
        }
      }
      if (action === "create" && !callerHasPermission(req, "*")) {
        const site = req.body?.integrationId,
          branch = req.body?.locationId;
        const visible = Number.isInteger(site)
          ? sql`${site} IN (${assignedSites(b, req.user!.id)})`
          : Number.isInteger(branch)
            ? sql`EXISTS (select 1 from user_location_assignments where user_id=${req.user!.id} and business_id=${b} and location_id=${branch})`
            : sql`false`;
        if (!(await db.execute(sql`select 1 where ${visible}`)).rowCount) {
          res.status(403).json({ success: false, message: "Choose an assigned store or branch." });
          return;
        }
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}
