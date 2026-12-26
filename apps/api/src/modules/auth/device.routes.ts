import { windowsLookup } from "./windowsLookup.js";
import { windowsFeatures } from "../sales/windowsFeatures.js";
import { registerDesk } from "./desk.js";
import express, { type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { pool } from "../../db/schema/index.js";
import { requireBusinessContext } from "../../middleware/business.js";
import { requireLocationAccess } from "../../middleware/location.js";
import { requireTerminalContext } from "../../middleware/terminalContext.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { requireAuth } from "../../middleware/auth.js";
import { authRateLimit, refreshRateLimit } from "../../middleware/rateLimit.js";
import { ForbiddenError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { logout, refresh, refreshInput, signIn, signInInput, verifyDevice } from "./deviceSessions.js";

import { androidBranches, androidOverview, androidProducts } from "./androidReads.js";

import { env } from "../../config/env.js";
import * as disconnected from "./androidOffline.js";
import {registerEnabled,registerOperation} from "./registerOperations.js";
import { officeEnabled, officeOperation } from "./office.js";
import { stockEnabled, stockOperation } from "./stockOperations.js";
import { tradeEnabled, tradeOperation } from "./trade.js";
import * as counter from "./counter.js";
import * as phone from "./androidCheckout.js";
import { androidHardware } from "./androidHardware.js";
import { quickProducts } from "./quickProducts.js";
import { basketsEnabled, basketOperation } from "./baskets.js";

const router = express.Router();
function handle(run: (req: Request) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    try {
      res.json({ data: await run(req) });
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ message: "Invalid device request." });
      return sendSafeError(res, error, "Unable to verify this installation.");
    }
  };
}

router.post("/login", authRateLimit, handle(req => signIn(signInInput.parse(req.body))));
router.post("/refresh", refreshRateLimit, handle(req => refresh(refreshInput.parse(req.body))));
router.post("/logout", refreshRateLimit, handle(req => logout(refreshInput.parse(req.body))));
router.get("/register", requireAuth, requireBusinessContext(), requireLocationAccess(), requireTerminalContext(),
  handle(async req => {
    if (!req.desktop) throw new ForbiddenError("An installed register is required.");
    const actor = req.membership!;
    const { rows: [business] } = await pool.query("SELECT name,mode FROM businesses WHERE id=$1", [actor.businessId]);
    const permissions = ["pos.view","pos.create_sale","products.view","products.print_labels","customers.view","inventory.view","taxes.view",
      "cash_register.open","cash_register.close","cash_register.view","cash_drawer.open","receipt_settings.view",
      ...(windowsFeatures(req).advanced && windowsFeatures(req).pricing ? ["pricing.price_override"] : []),
      ...(windowsFeatures(req).pricing ? ["pos.apply_discount"] : [])]
      .filter(p => callerHasPermission(req,p) && (req.subscriptionAccess?.accessMode === "full" || p.endsWith(".view")));
    return { user: { id:req.user!.id, fullName:req.user!.fullName, email:req.user!.email },
      businesses: [{businessId:actor.businessId,businessName:business.name,mode:business.mode,
        roleSlug:actor.roleSlug,roleName:actor.roleName,permissions}],
      location:{ id:req.location!.locationId,name:req.location!.name,isDefault:true,status:"active" },
      ...windowsFeatures(req), offlineCash:env.windowsOffline && await phone.hasOfflineSchema(), baskets:await basketsEnabled(),officeTools:await officeEnabled(),stockTools:await stockEnabled(),trade:await tradeEnabled(),registerOperations:await registerEnabled(),deskTools:await registerEnabled(),counter:await counter.features(),terminalId:req.desktop.terminalId, accessMode:req.subscriptionAccess?.accessMode };
  }));
router.post("/register/lookup", requireAuth, requireBusinessContext(), requireLocationAccess(), requireTerminalContext(), handle(windowsLookup));
router.post("/baskets",handle(req=>basketOperation(req.get("Authorization"),req.body)));
router.post("/desk",handle(req=>registerDesk(req.get("Authorization"),req.body)));
router.post("/office",handle(req=>officeOperation(req.get("Authorization"),req.body)));
router.post("/stock",handle(req=>stockOperation(req.get("Authorization"),req.body)));
router.post("/trade",handle(req=>tradeOperation(req.get("Authorization"),req.body)));
router.post("/operations",handle(req=>registerOperation(req.get("Authorization"),req.body)));
router.post("/register/assist",requireAuth,requireBusinessContext(),requireLocationAccess(),requireTerminalContext(),handle(counter.counter));
router.post("/android/quick",handle(req=>quickProducts(req.get("Authorization"),req.body)));
router.post("/android/assist",handle(req=>counter.mobile(req.get("Authorization"),req.body)));
router.post("/android/branches", authRateLimit, handle(req => androidBranches(req.body)));
router.get("/android/overview", handle(req => androidOverview(req.get("Authorization"))));
router.get("/android/products", handle(req => androidProducts(req.get("Authorization"), req.query)));
router.post("/android/setup", authRateLimit, handle(req => phone.setup(req.body)));
router.get("/android/till", handle(async req => ({...await phone.status(req.get("Authorization")), ...await counter.features(),baskets:await basketsEnabled(),officeTools:await officeEnabled(),stockTools:await stockEnabled(),trade:await tradeEnabled(),registerOperations:await registerEnabled(),deskTools:await registerEnabled()})));
router.post("/android/open", handle(req => phone.open(req.get("Authorization"),req.body)));
router.post("/android/close", handle(req => phone.close(req.get("Authorization"),req.body)));
router.post("/android/tracking",handle(req=>phone.tracking(req.get("Authorization"),req.body)));
router.get("/android/catalog", handle(req => phone.catalog(req.get("Authorization"),req.query)));
router.post("/android/customer", handle(req => phone.customer(req.get("Authorization"),req.body)));
router.get("/android/customers", handle(req => phone.customers(req.get("Authorization"),req.query)));
router.post("/android/bundles", handle(req => phone.bundles(req.get("Authorization"),req.body)));
router.post("/android/delivery-zones", handle(req => phone.deliveryZones(req.get("Authorization"),req.body)));
router.post("/android/quote", handle(req => phone.quote(req.get("Authorization"),req.body)));
router.post("/android/pay", handle(req => phone.pay(req.get("Authorization"),req.body)));
const hardwareLimit = rateLimit({
  windowMs: 60_000,
  limit: req => req.body?.action === "drawer" ? 30 : req.body?.action === "status" ? 600 : 60,
  keyGenerator: (req, res) => res.locals.hardwareTill.userId + ":" +
    (req.body?.action === "drawer" ? "drawer" : req.body?.action === "status" ? "status" : "print"),
});
router.post("/android/hardware", async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  try {
    if (!env.androidHardware) throw new ForbiddenError("Android hardware is paused.");
    res.locals.hardwareTill = await phone.till(req.get("Authorization"));
    next();
  } catch (error) {
    sendSafeError(res, error, "Unable to verify this register.");
  }
}, hardwareLimit, handle(req => androidHardware(req.res!.locals.hardwareTill, req.body)));
router.post("/android/reserve", handle(req => disconnected.reserve(req.get("Authorization"),req.body)));
router.post("/android/recover", handle(req => disconnected.recover(req.get("Authorization"),req.body)));
router.post("/android/upload", handle(req => disconnected.upload(req.get("Authorization"),req.body)));
router.post("/android/resolve", handle(req => disconnected.resolve(req.get("Authorization"),req.body)));
router.post("/windows/reserve", handle(req => disconnected.reserve(req.get("Authorization"),req.body,"windows")));
router.post("/windows/recover", handle(req => disconnected.recover(req.get("Authorization"),req.body,"windows")));
router.post("/windows/upload", handle(req => disconnected.upload(req.get("Authorization"),req.body,"windows")));
router.post("/windows/resolve", handle(req => disconnected.resolve(req.get("Authorization"),req.body,"windows")));
router.get("/status", handle(req => verifyDevice(req.get("Authorization"))));
router.get("/report", handle(async req => {
  const snapshot = await verifyDevice(req.get("Authorization"));
  if (snapshot.terminalId !== null || !snapshot.permissions.includes("reports.sales.view")) throw new ForbiddenError("Use an owner reporting session.");
  const { rows: [totals] } = await pool.query(`SELECT count(*)::int AS "completedSales" FROM sales
    WHERE business_id=$1 AND location_id=$2 AND status='completed'`, [snapshot.businessId, snapshot.locationId]);
  return { ...totals, snapshot };
}));

// The signed-in user can review and revoke their own installations from the web.
// Managers can separately revoke a whole counter using /api/devices/revoke.
router.get("/sessions", requireAuth, handle(async req => {
  const { rows } = await pool.query(`SELECT id,user_agent AS device,created_at,last_used_at,expires_at
    FROM refresh_tokens WHERE user_id=$1 AND token_hash LIKE 'installed:%'
      AND revoked_at IS NULL AND expires_at>now() ORDER BY id DESC`, [req.user!.id]);
  return rows;
}));
router.post("/revoke", requireAuth, handle(async req => {
  const sessionId = z.number().int().positive().max(2147483647).parse(req.body?.sessionId);
  await pool.query(`UPDATE refresh_tokens SET revoked_at=now() WHERE id=$1 AND user_id=$2
    AND token_hash LIKE 'installed:%' AND revoked_at IS NULL`, [sessionId, req.user!.id]);
  return { revoked: true };
}));
export default router;
