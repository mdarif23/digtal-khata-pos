import express from "express";
import * as bridgeController from "./bridge.controller.js";
import { pool } from "../../db/schema/index.js";
import { hashTerminalSecret, requireTerminalAuth } from "../../middleware/terminalAuth.js";
import { authRateLimit, bridgePollRateLimit } from "../../middleware/rateLimit.js";

const router = express.Router();

router.post("/api/bridge/preview", authRateLimit, async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  try {
    const code = String(req.body?.code ?? "").trim().toUpperCase();
    if (code.length !== 8) return res.status(400).json({ message: "Invalid pairing code." });
    const { rows: [data] } = await pool.query(`SELECT b.id AS "businessId", b.name AS business,
      l.id AS "locationId", l.name AS location, t.terminal_id AS "terminalId"
      FROM terminal_pairing_codes t JOIN businesses b ON b.id=t.business_id
      JOIN locations l ON l.id=t.location_id AND l.business_id=b.id
      WHERE t.code_hash=$1 AND t.used_at IS NULL AND t.expires_at>now()
      AND b.status='active' AND l.status='active'`, [hashTerminalSecret(code)]);
    if (!data) return res.status(409).json({ message: "Check the pairing code or request a new one." });
    return res.json({ success: true, data });
  } catch (error) { return next(error); }
});

// Pairing exchange is public-by-design (the bridge has no credentials yet):
// the one-time code is the credential, IP rate-limited like auth endpoints.
router.post(
  "/api/bridge/pair",
  authRateLimit,
  bridgeController.bridgePair,
);

// Everything below requires a paired terminal's secret. Poll endpoints get
// a per-terminal ceiling so a runaway bridge cannot hammer the database.
const terminal = [requireTerminalAuth(), bridgePollRateLimit] as const;

router.get(
  "/api/bridge/terminal",
  ...terminal,
  bridgeController.bridgeTerminalSelf,
);
router.post(
  "/api/bridge/commands/claim",
  ...terminal,
  bridgeController.bridgeClaimCommands,
);
router.post(
  "/api/bridge/commands/:commandId/ack",
  ...terminal,
  bridgeController.bridgeAckCommand,
);

export default router;
