import { env } from "../../config/env.js";
import { locations } from "../../db/schema/locations.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import { assertWithinStoreLimit } from "../../services/entitlements.js";
import { lockOnlineAccess } from "../businesses/channelAccess.js";
import { assignedSites, manageableKeys } from "../businesses/channelScope.js";
import { recordAuditInTx } from "../../services/audit.js";
import { integrationPaused } from "../../config/integrationStops.js";
import type { Request, Response } from "express";
import { and, desc, eq, isNull, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { integrations } from "../../db/schema/integrations.js";
import { storefrontApiKeys } from "../../db/schema/storefrontApiKeys.js";
import {
  STOREFRONT_SCOPES,
  generatePublishableKey,
  generateSecretKey,
  hashSecretKey,
  type StorefrontScope,
} from "../../middleware/storefront.js";
import { getBusinessId } from "../../middleware/business.js";
import { ConflictError } from "../../utils/handleError.js";
import { assertFeature, getEntitlements } from "../../services/entitlements.js";
import { sendSafeError } from "../../utils/safeError.js";

const createKeySchema = z.object({
  name: z.string().trim().min(2, "Enter a key name").max(120),
  scopes: z
    .array(z.enum(STOREFRONT_SCOPES))
    .min(1, "Select at least one scope")
    .max(STOREFRONT_SCOPES.length),
  allowedDomains: z.array(z.string().trim().min(3).max(255)).max(10).optional(),
  sandboxOnly: z.boolean().optional(),
  expiresInDays: z.number().int().min(1).max(365).optional(),
  integrationId: z.number().int().positive().nullish(),
  newSiteLocationId: z.number().int().positive().optional(),
});

/**
 * Portal-side key management. The secret key is returned EXACTLY ONCE —
 * only its hash is stored, and no endpoint ever returns it again.
 */
export async function createKey(req: Request, res: Response) {
  const parsed = createKeySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      message: parsed.error.issues[0]?.message ?? "Invalid key data.",
    });
  }
  try {
    const businessId = getBusinessId(req);
    const entitlements = await getEntitlements(businessId);
    await assertFeature(entitlements, "storefrontApi");
    if (integrationPaused("KEYS", businessId)) {
      return res.status(503).json({ success: false, message: "New key issuance is paused." });
    }
    const sample = parsed.data.sandboxOnly === true;
    const branch = parsed.data.newSiteLocationId;
    if (
      parsed.data.scopes.includes("payments:write") &&
      (sample || (!branch && !parsed.data.integrationId) || !parsed.data.scopes.includes("orders:write"))
    )
      return res.status(400).json({
        success: false,
        message: "For payments, choose a dedicated live website and allow order creation.",
      });
    if (branch && parsed.data.integrationId)
      return res.status(400).json({ success: false, message: "Select one website." });
    if (sample && (parsed.data.integrationId || branch))
      return res
        .status(400)
        .json({ success: false, message: "Sandbox keys cannot bind to live stores." });
    if (!sample && req.body?.acknowledgeLiveData !== true) {
      return res.status(400).json({
        success: false,
        message: "Confirm that this key uses live business data. Orders can reserve real stock.",
      });
    }
    const owner = req.membership?.permissions.includes("*") === true;
    if (!owner && !sample && !branch && !parsed.data.integrationId)
      return res
        .status(403)
        .json({
          success: false,
          message: "Choose an assigned website. Shared access requires the business owner.",
        });
    const allowed = owner ? null : await listAccessibleLocationIds(businessId, req.user!.id, false);
    if (branch && !owner && !req.membership?.permissions.includes("integrations.manage"))
      return res.status(403).json({ success: false, message: "Store management access required." });
    const secretKey = generateSecretKey();
    const created = await db.transaction(async (tx) => {
      await lockOnlineAccess(tx, businessId, "storefrontApi");
      let integrationId = parsed.data.integrationId ?? null;
      if (branch) {
        const [active] = await tx
          .select({ id: locations.id })
          .from(locations)
          .where(
            and(
              eq(locations.id, branch),
              eq(locations.status, "active"),
              eq(locations.businessId, businessId),
            ),
          );
        if (!active || (allowed && !allowed.includes(branch)))
          throw new ConflictError("Choose an assigned active location.");
        const [usage] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(integrations)
          .where(and(eq(integrations.businessId, businessId), sql`status<>'disconnected'`));
        assertWithinStoreLimit(await getEntitlements(businessId, tx), usage?.n ?? 0);
        const [site] = await tx
          .insert(integrations)
          .values({
            businessId,
            platform: "custom_storefront",
            name: parsed.data.name,
            locationId: branch,
            status: "connected",
            customerSyncEnabled: false,
          })
          .returning({ id: integrations.id });
        if (!site) throw new ConflictError("Website could not be created.");
        integrationId = site.id;
      }
      if (parsed.data.integrationId != null) {
        const [site] = await tx
          .select({ id: integrations.id, location: integrations.locationId })
          .from(integrations)
          .where(
            and(
              eq(integrations.id, parsed.data.integrationId),
              eq(integrations.businessId, businessId),
              eq(integrations.status, "connected"),
              eq(integrations.platform, "custom_storefront"),
              owner ? undefined : sql`integrations.id IN (${assignedSites(businessId, req.user!.id)})`,
            ),
          );
        if (!site || (allowed && (!site.location || !allowed.includes(site.location))))
          throw new ConflictError("Choose an assigned, connected website for this business.");
      }
      const publishableKey = generatePublishableKey();
      const [created] = await tx
        .insert(storefrontApiKeys)
        .values({
          businessId,
          integrationId,
          name: parsed.data.name,
          publishableKey,
          environment: sample ? "sandbox" : "live",
          sandboxOnly: sample,
          expiresAt: parsed.data.expiresInDays
            ? new Date(Date.now() + parsed.data.expiresInDays * 86400000)
            : null,
          secretKeyHash: hashSecretKey(secretKey),
          scopes: parsed.data.scopes as StorefrontScope[],
          allowedDomains: parsed.data.allowedDomains ?? null,
        })
        .returning({
          id: storefrontApiKeys.id,
          integrationId: storefrontApiKeys.integrationId,
          publishableKey: storefrontApiKeys.publishableKey,
        });
      if (!created) {
        throw new Error("Key insert returned no row.");
      }
      await recordAuditInTx(tx, {
        businessId,
        actorUserId: req.user!.id,
        action: "storefront.key_issued",
        entityType: "api_key",
        entityId: created.id,
        metadata: { integrationId, scopes: parsed.data.scopes, sandbox: sample },
      });
      return created;
    });
    res
      .set("Cache-Control", "no-store")
      .status(201)
      .json({
        success: true,
        message: "API key created. The secret key is shown once — store it securely.",
        data: {
          id: created.id,
          name: parsed.data.name,
          integrationId: created.integrationId,
          publishableKey: created.publishableKey,
          environment: sample ? "sandbox" : "live",
          sandboxOnly: sample,
          secretKey, // one-time response
          scopes: parsed.data.scopes,
        },
      });
  } catch (err) {
    sendSafeError(res, err, "Unable to create the API key right now.");
  }
}

function keyAccess(req: Request) {
  return manageableKeys(
    getBusinessId(req),
    req.user!.id,
    req.membership?.permissions.includes("*") === true,
  );
}

export async function listKeys(req: Request, res: Response) {
  try {
    const keys = await db
      .select({
        id: storefrontApiKeys.id,
        name: storefrontApiKeys.name,
        integrationId: storefrontApiKeys.integrationId,
        publishableKey: storefrontApiKeys.publishableKey,
        scopes: storefrontApiKeys.scopes,
        allowedDomains: storefrontApiKeys.allowedDomains,
        environment: storefrontApiKeys.environment,
        sandboxOnly: storefrontApiKeys.sandboxOnly,
        requestCount: storefrontApiKeys.requestCount,
        minuteLimit: sql<number>`${env.storefrontRateLimitPerMinute}::integer`,
        minuteHits: sql<number>`coalesce((SELECT hits FROM channel_api_windows w
          WHERE w.key_id=${storefrontApiKeys.id} AND w.window_start>now()-interval '1 minute'),0)`,
        resetsAt: sql<string | null>`(SELECT (window_start + interval '1 minute')::text FROM channel_api_windows w
          WHERE w.key_id=${storefrontApiKeys.id} AND w.window_start>now()-interval '1 minute')`,
        lastUsedAt: storefrontApiKeys.lastUsedAt,
        suspendedAt: storefrontApiKeys.suspendedAt,
        expiresAt: storefrontApiKeys.expiresAt,
        revokedAt: storefrontApiKeys.revokedAt,
        createdAt: storefrontApiKeys.createdAt,
      })
      .from(storefrontApiKeys)
      .where(and(eq(storefrontApiKeys.businessId, getBusinessId(req)), keyAccess(req)))
      .orderBy(desc(storefrontApiKeys.id));
    res.set("Cache-Control", "no-store").status(200).json({ success: true, data: keys });
  } catch (err) {
    sendSafeError(res, err, "Unable to load API keys right now.");
  }
}

export async function revokeKey(req: Request, res: Response) {
  const keyId = Number(req.params.keyId);
  if (!Number.isInteger(keyId) || keyId <= 0) {
    return res.status(400).json({ success: false, message: "A valid key ID is required." });
  }
  try {
    await db.transaction(async (tx) => {
      const revoked = await tx
        .update(storefrontApiKeys)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(storefrontApiKeys.id, keyId),
            keyAccess(req),
            eq(storefrontApiKeys.businessId, getBusinessId(req)),
            isNull(storefrontApiKeys.revokedAt),
          ),
        )
        .returning({ id: storefrontApiKeys.id });
      if (revoked.length === 0) {
        throw new ConflictError("Key not found or already revoked.");
      }
      await recordAuditInTx(tx, {
        businessId: getBusinessId(req),
        actorUserId: req.user!.id,
        action: "storefront.key_revoked",
        entityType: "api_key",
        entityId: keyId,
      });
    });
    res
      .status(200)
      .json({ success: true, message: "API key revoked. Storefronts using it fail immediately." });
  } catch (err) {
    sendSafeError(res, err, "Unable to revoke the API key right now.");
  }
}

export async function resumeKey(req: Request, res: Response) {
  const businessId = getBusinessId(req);
  const id = Number(req.params.keyId);
  if (!Number.isSafeInteger(id) || id < 1 || req.body?.acknowledgeLiveData !== true)
    return res.status(400).json({ success: false, message: "Confirm live access before resuming." });
  try {
    await db.transaction(async (tx) => {
      await lockOnlineAccess(tx, businessId, "storefrontApi");
      const [row] = await tx
        .update(storefrontApiKeys)
        .set({ suspendedAt: null })
        .where(
          and(
            eq(storefrontApiKeys.id, id),
            eq(storefrontApiKeys.businessId, businessId),
            keyAccess(req),
            isNotNull(storefrontApiKeys.suspendedAt),
            isNull(storefrontApiKeys.revokedAt),
            sql`(integration_id IS NULL OR EXISTS (SELECT 1 FROM integrations i WHERE i.id=storefront_api_keys.integration_id AND i.status='connected'))`,
            sql`(expires_at IS NULL OR expires_at > now())`,
          ),
        )
        .returning({ id: storefrontApiKeys.id });
      if (!row) throw new ConflictError("This key cannot be resumed.");
      await recordAuditInTx(tx, {
        businessId,
        actorUserId: req.user!.id,
        action: "storefront.key_resumed",
        entityType: "api_key",
        entityId: id,
      });
    });
    res.json({ success: true, message: "API key resumed." });
  } catch (err) {
    sendSafeError(res, err, "Unable to resume this API key.");
  }
}
