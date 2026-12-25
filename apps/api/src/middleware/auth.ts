import type { NextFunction, Request, Response } from "express";
import { eq } from "drizzle-orm";
import { jwtVerify } from "jose";
import { ZodError } from "zod";
import { db } from "../db/schema/index.js";
import { users } from "../db/schema/users.js";
import { localAccess } from "../store/access.js";
import { env } from "../config/env.js";
import { ForbiddenError, UnauthorizedError } from "../utils/handleError.js";
import { sendSafeError } from "../utils/safeError.js";

const jwtSecret = new TextEncoder().encode(env.jwtSecret);

// Explicit register surface. No generic desktop access to account, admin,
// offline replay, payments, arbitrary hardware actions or other branches.
function registerRoute(req: Request) {
  const path = req.originalUrl.split("?")[0] ?? "";
  if (req.method==="GET" && env.nativeAdvanced && !env.syncEnabled &&
      /^\/api\/variant\/[1-9]\d*\/sell-units$/.test(path)) return true;
  if (req.method === "GET") return /^\/api\/(auth\/device\/register|products|product\/(select-options|variant-options)|variants|categories|brands|units|tax-rates|customers|pos-settings|receipt-settings|document-settings|speed-keys|registers(\/denominations)?|sessions\/current|sales\/delivery-zones|sync\/operations|hardware\/commands\/(\d+|request\/[\da-f-]+))$/.test(path);
  if (req.method !== "POST") return false;
  if (path === "/api/auth/device/register/lookup" || path === "/api/auth/device/register/assist") return true;
  if (path === "/api/hardware/commands") return req.body?.type === "drawer_open" &&
    Number.isSafeInteger(req.body.saleId) && req.body.saleId > 0 &&
    req.body.terminalId === Number(req.get("X-Terminal-Id"));
  return /^\/api\/(sales(\/quote)?|variants\/batch-snapshots|registers\/\d+\/open|sessions\/\d+\/close)$/.test(path);
}

const AUTH_REQUIRED = {
  success: false,
  message: "Authentication required.",
} as const;

const AUTH_INVALID = {
  success: false,
  message: "Your session is invalid or has expired.",
} as const;

/**
 * Verifies the Bearer access token (signature, expiry, type) and loads the
 * current user from the database so deactivated accounts lose access
 * immediately instead of at token expiry.
 */
export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    return res.status(401).json(AUTH_REQUIRED);
  }
  const token = header.slice("Bearer ".length).trim();
  if (token === "") {
    return res.status(401).json(AUTH_REQUIRED);
  }

  // Distinguish a bad credential from an unavailable account lookup.
  // A spurious 401 causes every active browser tab to rotate its cookie.
  const verified = await jwtVerify(token, jwtSecret, { algorithms: ["HS256"] })
    .catch(() => null);
  if (!verified) return res.status(401).json(AUTH_INVALID);
  const { payload } = verified;
  try {
    let userId: number;
    let storeVersion = payload.storeVersion;
    if (env.windowsPilot && payload.typ === "installed-access" && registerRoute(req)) {
      const { verifyDevice } = await import("../modules/auth/deviceSessions.js");
      const snapshot = await verifyDevice(header);
      const scope = payload.scope as { station: string; storeVersion: string | null };
      if (snapshot.platform !== "windows" || !snapshot.terminalId || !scope.station ||
          snapshot.businessId !== Number(req.get("X-Business-Id")) ||
          snapshot.locationId !== Number(req.get("X-Location-Id")) ||
          snapshot.terminalId !== Number(req.get("X-Terminal-Id"))) {
        return res.status(403).json(AUTH_INVALID);
      }
      req.desktop = { terminalId: snapshot.terminalId, station: scope.station };
      userId = snapshot.userId;
      storeVersion = scope.storeVersion;
    } else {
      if (payload.typ !== "access" || typeof payload.sub !== "string") return res.status(401).json(AUTH_INVALID);
      userId = Number(payload.sub);
    }
    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(401).json(AUTH_INVALID);
    }

    const [user] = await db
      .select({
        id: users.id,
        email: users.email,
        fullName: users.fullName,
        platformRole: users.platformRole,
        isActive: users.isActive,
        emailVerified: users.emailVerifiedAt,
      })
      .from(users)
      .where(eq(users.id, userId));

    if (!user || !user.isActive) {
      return res.status(401).json(AUTH_INVALID);
    }

    if (env.syncEnabled) {
      const access = await localAccess(userId);
      if (!access || access.version !== storeVersion) return res.status(401).json(AUTH_INVALID);
    }
    req.user = {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      platformRole: user.platformRole,
      emailVerified: user.emailVerified !== null,
    };
    next();
  } catch (err) {
    if (err instanceof UnauthorizedError || err instanceof ForbiddenError || err instanceof ZodError) {
      return res.status(401).json(AUTH_INVALID);
    }
    return sendSafeError(res, err, "Unable to verify the account right now.");
  }
}
