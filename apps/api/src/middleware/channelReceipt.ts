import type { Request, Response, RequestHandler } from "express";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/schema/index.js";
import { getBusinessId } from "./business.js";

const operation = z.string().uuid();

// Only after membership, permissions and scope have been checked. The receipt
// contains no request body, credentials, remote URLs or response payload.
export function trackChannelWrite(action: string): RequestHandler {
  return async (req, res, next) => {
    if (req.query.operationId === undefined) return next();
    const id = operation.safeParse(req.query.operationId);
    if (!id.success) {
      res.status(400).json({ success: false, message: "Invalid operation ID." });
      return;
    }
    const business = getBusinessId(req);
    const actor = req.user!.id;
    try {
      const claimed = await db.execute(sql`INSERT INTO channel_operation_receipts
        (operation_id,business_id,actor_id,action) VALUES (${id.data},${business},${actor},${action})
        ON CONFLICT DO NOTHING RETURNING operation_id`);
      if (!claimed.rowCount) {
        res
          .status(409)
          .json({ success: false, message: "Already submitted. Check the original operation." });
        return;
      }
      // The controller can finish even if the client timed out and closed the socket.
      const json = res.json.bind(res);
      res.json = (body: unknown) => {
        res.json = json;
        const status = res.statusCode;
        void db
          .execute(
            sql`UPDATE channel_operation_receipts SET
          http_status=${status},finished_at=now() WHERE operation_id=${id.data}`,
          )
          .then(() => {
            if (!res.destroyed) json(body);
          })
          .catch(() => {
            if (!res.destroyed) json(body);
          });
        return res;
      };
      next();
    } catch (err) {
      next(err);
    }
  };
}

export async function channelReceipt(req: Request, res: Response) {
  const id = operation.safeParse(req.params.operationId);
  if (!id.success) return res.status(400).json({ success: false, message: "Invalid operation ID." });
  const result = await db.execute(sql`SELECT action,http_status AS status,finished_at AS "finishedAt"
    FROM channel_operation_receipts WHERE business_id=${getBusinessId(req)}
    AND actor_id=${req.user!.id} AND operation_id=${id.data}`);
  res.set("Cache-Control", "no-store");
  if (!result.rows.length) return res.status(404).json({ success: false, message: "No receipt found." });
  return res.json({ success: true, data: result.rows[0] });
}
