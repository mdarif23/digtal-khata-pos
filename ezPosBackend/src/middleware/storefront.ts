import {sandbox} from "../modules/storefront/sandbox.js";
import { createHash, randomBytes } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "../db/schema/index.js";
import { businesses } from "../db/schema/businesses.js";
import { getBusinessId } from "./business.js";
import { storefrontApiKeys } from "../db/schema/storefrontApiKeys.js";
import { integrations } from "../db/schema/integrations.js";
import { getEntitlements, planHasFeature } from "../services/entitlements.js";
import { computeSubscriptionState } from "../utils/subscription.js";
import { env } from "../config/env.js";

/**
 * Storefront API authentication (Phase 9.2).
 *
 * - `ezpos_pk_…` (publishable, stored plain): catalog reads only, optional
 *   Origin/Referer domain restriction.
 * - `ezpos_sk_…` (secret, stored SHA-256 hashed): server-to-server; order
 *   scopes. Shown once at creation.
 *
 * Every request re-reads the key row, so revocation is immediate. Requests
 * use a shared PostgreSQL counter per key and one-minute window.
 */

export const STOREFRONT_SCOPES = [
  "products:read",
  "inventory:read",
  "orders:read",
  "orders:write",
  "orders:manage",
  "payments:write",
] as const;

export type StorefrontScope = (typeof STOREFRONT_SCOPES)[number];

const PUBLISHABLE_SCOPES: StorefrontScope[] = ["products:read", "inventory:read"];

export interface StorefrontContext {
  keyId: number;
  sandboxOnly?:boolean;
  businessId: number;
  integrationId: number | null;
  scopes: StorefrontScope[];
  isPublishable: boolean;
  /** Business operating mode, for requireBusinessMode(). */
  mode: "physical_only" | "online_only" | "omnichannel";
}

declare module "express-serve-static-core" {
  interface Request {
    storefront?: StorefrontContext;
  }
}

export function generatePublishableKey(): string {
  return `ezpos_pk_${randomBytes(24).toString("hex")}`;
}

export function generateSecretKey(): string {
  return `ezpos_sk_${randomBytes(24).toString("hex")}`;
}

export function hashSecretKey(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

// One fixed window per key shared across processes, using the database clock.
async function rateLimitKey(keyId:number){
 const {rows:[row]}=await db.execute<{hits:number}>(sql`INSERT INTO channel_api_windows(key_id,window_start,hits)
 VALUES(${keyId},now(),1) ON CONFLICT(key_id) DO UPDATE SET
 hits=CASE WHEN channel_api_windows.window_start<=now()-interval '1 minute' THEN 1 ELSE channel_api_windows.hits+1 END,
 window_start=CASE WHEN channel_api_windows.window_start<=now()-interval '1 minute' THEN now() ELSE channel_api_windows.window_start END RETURNING hits`);
 return row&&row.hits<=env.storefrontRateLimitPerMinute;
}

function domainAllowed(
  ctx: {
    allowedDomains: string[] | null;
    isPublishable: boolean;
  },
  req: Request,
): boolean {
  if (!ctx.isPublishable || !ctx.allowedDomains || ctx.allowedDomains.length === 0) {
    return true; // domain restrictions apply to publishable keys only
  }
  const origin = (req.headers.origin ?? req.headers.referer ?? "") as string;
  if (!origin) return false;
  // Q3-002: match the HOSTNAME exactly (suffix on dot boundaries) — the old
  // substring check let `https://shop.example.com.evil.io` (or a referer
  // query string) impersonate an allowed domain.
  let hostname: string | null = null;
  try {
    hostname = new URL(origin).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!hostname) return false;
  return ctx.allowedDomains.some((domain) => {
    const allowed = domain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    if (!allowed) return false;
    return hostname === allowed || hostname.endsWith(`.${allowed}`);
  });
}

export function authenticateStorefrontKey(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  void (async () => {
    const header = req.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!token.startsWith("ezpos_pk_") && !token.startsWith("ezpos_sk_")) {
      return res.status(401).json({
        success: false,
        message: "A storefront API key is required (Authorization: Bearer …).",
      });
    }

    const isPublishable = token.startsWith("ezpos_pk_");
    // Resolve the current mode with the key on every request. Select only
    // authorization fields and avoid loading the secret hash or usage history.
    const [key] = await db
      .select({
        id: storefrontApiKeys.id,
        businessId: storefrontApiKeys.businessId,
        integrationId: storefrontApiKeys.integrationId,
        allowedDomains: storefrontApiKeys.allowedDomains,
        scopes: storefrontApiKeys.scopes,
        sandboxOnly: storefrontApiKeys.sandboxOnly,
        suspendedAt: storefrontApiKeys.suspendedAt,
        expiresAt: storefrontApiKeys.expiresAt,
        mode: businesses.mode,
        businessStatus: businesses.status,
      })
      .from(storefrontApiKeys)
      .innerJoin(businesses, eq(businesses.id, storefrontApiKeys.businessId))
      .where(
        and(
          isPublishable
            ? eq(storefrontApiKeys.publishableKey, token)
            : eq(storefrontApiKeys.secretKeyHash, hashSecretKey(token)),
          isNull(storefrontApiKeys.revokedAt),
        ),
      )
      .limit(1);

    if (!key || key.suspendedAt || (key.expiresAt && key.expiresAt <= new Date())) {
      return res.status(401).json({
        success: false,
        message: "This API key is invalid or has been revoked.",
      });
    }
    if (!(await rateLimitKey(key.id))) {
      res.set("Retry-After", "60");
      return res.status(429).json({
        success: false,
        message: "API rate limit exceeded for this key. Try again shortly.",
      });
    }

    const expected = req.get("X-Ezpos-Environment");
    if (expected !== undefined && expected !== (key.sandboxOnly ? "sandbox" : "live")) {
      return res
        .status(403)
        .json({ success: false, message: "Choose a key for the requested environment." });
    }
    const entitlement = await getEntitlements(key.businessId);
    if (
      key.businessStatus !== "active" ||
      !planHasFeature(entitlement, "storefrontApi") ||
      computeSubscriptionState(entitlement.subscription).accessMode !== "full"
    ) {
      return res.status(403).json({ success: false, message: "Storefront access is inactive." });
    }
    if (key.integrationId !== null) {
      const [linked] = await db
        .select({ id: integrations.id })
        .from(integrations)
        .where(
          and(
            eq(integrations.id, key.integrationId),
            eq(integrations.businessId, key.businessId),
            eq(integrations.status, "connected"),
          ),
        );
      if (!linked)
        return res.status(403).json({ success: false, message: "Store connection inactive." });
    }
    const scopes = isPublishable
      ? PUBLISHABLE_SCOPES.filter((scope) => key.scopes.includes(scope))
      : (key.scopes as StorefrontScope[]);
    if (!domainAllowed({ allowedDomains: key.allowedDomains, isPublishable }, req)) {
      return res.status(403).json({
        success: false,
        message: "This origin is not allowed for this API key.",
      });
    }

    const origin = req.get("Origin");
    if (isPublishable && req.method === "GET" && origin && /^https?:[/][/]/i.test(origin)) {
      res.vary("Origin");
      res.removeHeader("Access-Control-Allow-Credentials");
      res.set("Access-Control-Allow-Origin", origin);
      res.set("Access-Control-Expose-Headers", "X-Ezpos-Environment, X-Ezpos-Truncated, Retry-After");
    }
    res.set("Cache-Control", "private, no-store");
    const [recorded] = await db
      .update(storefrontApiKeys)
      .set({
        requestCount: sql`least(${storefrontApiKeys.requestCount}::bigint + 1,2147483647)::int`,
        lastUsedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(storefrontApiKeys.id, key.id),
          isNull(storefrontApiKeys.revokedAt),
          isNull(storefrontApiKeys.suspendedAt),
          sql`(${storefrontApiKeys.expiresAt} IS NULL OR ${storefrontApiKeys.expiresAt}>clock_timestamp())`,
        ),
      )
      .returning({ id: storefrontApiKeys.id });
    if (!recorded) return res.status(401).json({ success: false, message: "API key is inactive." });

    req.storefront = {
      keyId: key.id,
      sandboxOnly: key.sandboxOnly,
      businessId: key.businessId,
      integrationId: key.integrationId,
      scopes,
      isPublishable,
      mode: key.mode,
    };
    next();
  })().catch((err) => {
    console.error("Storefront auth failed:", err);
    res.status(500).json({ success: false, message: "Authentication failed." });
  });
}

export function requireStorefrontScope(scope: StorefrontScope) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.storefront?.scopes.includes(scope)) {
      if(req.storefront.sandboxOnly){void sandbox(req,res);return;}
      next();
      return;
    }
    res.status(403).json({
      success: false,
      message: `This API key does not have the '${scope}' scope.`,
    });
  };
}

/** Storefront surfaces exist only for online-capable businesses. */
export function requireBusinessMode(
  ...modes: ("physical_only" | "online_only" | "omnichannel")[]
) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.storefront && modes.includes(req.storefront.mode)) {
      next();
      return;
    }
    res.status(403).json({
      success: false,
      message:
        "This business is not configured for online sales. Switch the business mode first.",
    });
  };
}

/** Portal-side mode gate: reads the verified business's mode from the DB. */
export function requireBusinessModePortal(
  ...modes: ("physical_only" | "online_only" | "omnichannel")[]
) {
  return (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      try {
        const [business] = await db
          .select({ mode: businesses.mode })
          .from(businesses)
          .where(eq(businesses.id, getBusinessId(req)));
        if (business && modes.includes(business.mode)) {
          next();
          return;
        }
        res.status(403).json({
          success: false,
          message:
            "This business is not configured for online sales. Switch the business mode first.",
        });
      } catch (err) {
        console.error("Business mode check failed:", err);
        res
          .status(500)
          .json({ success: false, message: "Unable to verify the business mode." });
      }
    })();
  };
}

/**
 * Generic surface gate for the authenticated business chain (runs after
 * requireBusinessContext/requireBusinessAccess): blocks routes belonging to
 * a surface the business has not activated in its operating model — e.g.
 * counter sales for an online-only business. The DB is re-read per request,
 * so a mode switch takes effect immediately. Message varies by direction.
 */
export function requireSurfaceModes(
  modes: ("physical_only" | "online_only" | "omnichannel")[],
  message?: string,
) {
  return (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      try {
        const [business] = await db
          .select({ mode: businesses.mode })
          .from(businesses)
          .where(eq(businesses.id, getBusinessId(req)));
        if (business && modes.includes(business.mode)) {
          next();
          return;
        }
        res.status(403).json({
          success: false,
          code: "SURFACE_NOT_ACTIVE",
          message:
            message ??
            "This feature is not active for the current operating model. Switch it in Settings → Business Operations.",
        });
      } catch (err) {
        console.error("Business surface check failed:", err);
        res
          .status(500)
          .json({ success: false, message: "Unable to verify the business mode." });
      }
    })();
  };
}
