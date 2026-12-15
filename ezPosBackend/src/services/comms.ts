import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, desc, eq, gte, isNull, lt, lte, ne, sql } from "drizzle-orm";
import { db } from "../db/schema/index.js";
import {
  commMessages,
  commProviders,
  commSettings,
  commTemplates,
} from "../db/schema/comms.js";
import { customers } from "../db/schema/customers.js";
import { sales } from "../db/schema/sales.js";
import { env } from "../config/env.js";
import { recordAudit, type Tx } from "./audit.js";
import { BadRequestError, ConflictError, NotFoundError } from "../utils/handleError.js";

/**
 * Customer communication service (Phase 2C — master prompt Feature 6).
 *
 * Provider abstraction: console (dev default), generic_http (any Bangladesh
 * SMS gateway with a simple REST API — URL/headers/body are configured per
 * business with {{recipient}}/{{body}} placeholders), whatsapp_cloud (the
 * OFFICIAL Meta WhatsApp Business Cloud API), resend (email). Configs are
 * AES-256-GCM encrypted at rest; the API exposes only masked previews.
 *
 * Consent (F6-F): marketing sends REQUIRE the customer's marketing_opt_in;
 * transactional sends are skipped when transactional_opt_out is set; a
 * per-customer daily cap prevents abuse. Messages persist BEFORE delivery.
 */

// ---------------------------------------------------------------------------
// Config encryption (AES-256-GCM)
// ---------------------------------------------------------------------------

function configKey(): Buffer {
  const secret =
    process.env.EZPOS_COMM_SECRET ??
    process.env.AUTH_JWT_SECRET ??
    "ezpos-dev-only-secret";
  return createHash("sha256").update(secret, "utf8").digest();
}

export function encryptConfig(config: Record<string, unknown>): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", configKey(), iv);
  const plaintext = Buffer.from(JSON.stringify(config), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;
}

export function decryptConfig(encrypted: string): Record<string, unknown> {
  const [ivB64, tagB64, dataB64] = encrypted.split(":");
  if (!ivB64 || !tagB64 || !dataB64) {
    throw new Error("Malformed provider config ciphertext.");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    configKey(),
    Buffer.from(ivB64, "base64"),
  );
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]);
  return JSON.parse(plaintext.toString("utf8")) as Record<string, unknown>;
}

const SECRET_KEYS = /(key|token|secret|password|authorization)/i;

/** The masked preview the API returns — never the secrets themselves. */
export function maskConfig(config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    out[key] = SECRET_KEYS.test(key)
      ? typeof value === "string" && value.length > 4
        ? `${value.slice(0, 2)}••••`
        : "••••"
      : value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

export interface DeliveryResult {
  providerMessageId: string | null;
}

async function deliverViaConsole(
  recipient: string,
  body: string,
  channel: string,
): Promise<DeliveryResult> {
  // Dev/observability provider: logs instead of sending. Marks messages
  // sent so the flow is testable end-to-end without credentials.
  console.info(`[comms:${channel}] -> ${recipient}: ${body.slice(0, 160)}`);
  return { providerMessageId: `console-${randomBytes(6).toString("hex")}` };
}

async function deliverViaWhatsappCloud(
  config: Record<string, unknown>,
  recipient: string,
  body: string,
): Promise<DeliveryResult> {
  const phoneNumberId = String(config.phoneNumberId ?? "");
  const accessToken = String(config.accessToken ?? "");
  if (!phoneNumberId || !accessToken) {
    throw new Error("whatsapp_cloud requires phoneNumberId and accessToken.");
  }
  const to = recipient.replace(/[^\d]/g, "");
  const res = await fetch(
    `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to,
        type: "text",
        text: { body },
      }),
    },
  );
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`WhatsApp Cloud API error ${res.status}: ${text.slice(0, 300)}`);
  }
  const json = (await res.json()) as {
    messages?: { id: string }[];
  };
  return { providerMessageId: json.messages?.[0]?.id ?? null };
}

async function deliverViaGenericHttp(
  config: Record<string, unknown>,
  recipient: string,
  body: string,
  signal?: AbortSignal,
): Promise<DeliveryResult> {
  const urlTemplate = String(config.url ?? "");
  if (!urlTemplate) {
    throw new Error("generic_http requires a configured url template.");
  }
  const url = urlTemplate
    .replace(/\{\{recipient\}\}/g, encodeURIComponent(recipient))
    .replace(/\{\{body\}\}/g, encodeURIComponent(body));
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const headerConfig = (config.headers ?? {}) as Record<string, string>;
  for (const [key, value] of Object.entries(headerConfig)) {
    headers[key] = String(value);
  }
  const method = String(config.method ?? "POST").toUpperCase();
  let payload: string | undefined;
  if (method === "POST" || method === "PUT") {
    const bodyTemplate = String(config.body ?? "");
    // O3-005: substitutions are JSON-encoded, not quote-escaped — a
    // customer name with a newline/backslash used to rewrite the gateway
    // payload (field injection into loosely-parsed gateways). JSON.stringify
    // of the STRING value yields an exact, safely-quoted literal; the
    // wrapping quotes are trimmed so `{{body}}` composes inside templates.
    const jsonValue = (value: string) =>
      JSON.stringify(value).slice(1, -1);
    payload = bodyTemplate
      ? bodyTemplate
          .replace(/\{\{recipient\}\}/g, jsonValue(recipient))
          .replace(/\{\{body\}\}/g, jsonValue(body))
      : JSON.stringify({ recipient, body });
  }
  const res = await fetch(url, {
    method,
    headers,
    ...(signal ? { signal, redirect: "error" as const } : {}),
    ...(payload !== undefined ? { body: payload } : {}),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Provider error ${res.status}: ${text.slice(0, 300)}`);
  }
  const text = await res.text();
  let id: string | null = null;
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    id = (json.message_id ?? json.messageId ?? json.id ?? null) as string | null;
  } catch {
    id = null;
  }
  return { providerMessageId: id };
}

async function deliverViaResend(
  config: Record<string, unknown>,
  recipient: string,
  subject: string,
  body: string,
  signal?: AbortSignal,
): Promise<DeliveryResult> {
  const apiKey = String(config.apiKey ?? "");
  const from = String(config.from ?? "");
  if (!apiKey || !from) {
    throw new Error("resend requires apiKey and from.");
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    ...(signal ? { signal, redirect: "error" as const } : {}),
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [recipient],
      subject: subject || "Message from your store",
      text: body,
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Resend error ${res.status}: ${text.slice(0, 300)}`);
  }
  const json = (await res.json()) as { id?: string };
  return { providerMessageId: json.id ?? null };
}

// ---------------------------------------------------------------------------
// Templates + settings
// ---------------------------------------------------------------------------

export const DEFAULT_TEMPLATES: Record<string, string> = {
  sale_receipt:
    "Thank you for your purchase! Invoice {{invoiceNumber}} — Total ৳{{total}}. Paid ৳{{paid}}. Due ৳{{due}}.",
  due_reminder:
    "Dear {{customerName}}, a friendly reminder: your invoice {{invoiceNumber}} has ৳{{due}} outstanding. Please pay at your convenience.",
  payment_received:
    "Payment received: ৳{{amount}} for invoice {{invoiceNumber}}. Thank you!",
  // Demand Tracker (phase 4): sent transactionally when a requested
  // product is received into stock and the customer asked to be told.
  product_arrived:
    "Good news! The product you asked for — {{productName}} — is now in stock. Visit us to pick it up.",
  // Purchase Order Communication (owner decision: Bangla-first): the
  // business's default PO message. Channel-specific bodies live in
  // purchaseComms/poTemplates.ts (email carries a subject); this seed is
  // the WhatsApp body and the Comms-settings allow-list entry — an owner
  // can save their own wording over it per channel.
  purchase_order:
    "আসসালামু আলাইকুম {{supplier_name}},\n\nআমাদের ক্রয়াদেশের বিবরণ:\n\nক্রয়াদেশ নম্বর: {{po_number}}\nব্যবসা: {{business_name}}\nসর্বমোট: {{total_amount}}\nপণ্য: {{item_count}} আইটেম\nডেলিভারি প্রত্যাশা: {{expected_delivery}}\n\nঅনুগ্রহ করে পণ্যের প্রাপ্যতা ও ডেলিভারির সময় নিশ্চিত করুন।\n\nধন্যবাদ,\n{{business_name}}",
  custom: "{{body}}",
};

export async function getCommSettings(businessId: number) {
  const [row] = await db
    .select()
    .from(commSettings)
    .where(eq(commSettings.businessId, businessId))
    .limit(1);
  return row ?? null;
}

export async function getCommSettingsWithDefaults(businessId: number) {
  const row = await getCommSettings(businessId);
  return {
    autoReceiptEnabled: row?.autoReceiptEnabled ?? false,
    dueRemindersEnabled: row?.dueRemindersEnabled ?? false,
    dailyCapPerCustomer: row?.dailyCapPerCustomer ?? 3,
    hasWebhookSecret: Boolean(row?.webhookSecret),
  };
}

export async function upsertCommSettings(
  businessId: number,
  patch: {
    autoReceiptEnabled?: boolean | undefined;
    dueRemindersEnabled?: boolean | undefined;
    dailyCapPerCustomer?: number | undefined;
  },
) {
  const current = await getCommSettings(businessId);
  await db
    .insert(commSettings)
    .values({
      businessId,
      autoReceiptEnabled: patch.autoReceiptEnabled ?? current?.autoReceiptEnabled ?? false,
      dueRemindersEnabled: patch.dueRemindersEnabled ?? current?.dueRemindersEnabled ?? false,
      dailyCapPerCustomer: patch.dailyCapPerCustomer ?? current?.dailyCapPerCustomer ?? 3,
    })
    .onConflictDoUpdate({
      target: commSettings.businessId,
      set: {
        ...(patch.autoReceiptEnabled !== undefined
          ? { autoReceiptEnabled: patch.autoReceiptEnabled }
          : {}),
        ...(patch.dueRemindersEnabled !== undefined
          ? { dueRemindersEnabled: patch.dueRemindersEnabled }
          : {}),
        ...(patch.dailyCapPerCustomer !== undefined
          ? { dailyCapPerCustomer: patch.dailyCapPerCustomer }
          : {}),
        updatedAt: new Date(),
      },
    });
  return getCommSettingsWithDefaults(businessId);
}

export async function listTemplates(businessId: number) {
  return db
    .select()
    .from(commTemplates)
    .where(eq(commTemplates.businessId, businessId))
    .orderBy(commTemplates.templateKey, commTemplates.channel);
}

export async function upsertTemplate(
  businessId: number,
  input: {
    templateKey: string;
    channel: string;
    name: string;
    body: string;
    isActive: boolean;
  },
) {
  if (!DEFAULT_TEMPLATES.hasOwnProperty(input.templateKey)) {
    throw new BadRequestError("Unknown template key.");
  }
  if (!["sms", "whatsapp", "email"].includes(input.channel)) {
    throw new BadRequestError("Invalid channel.");
  }
  const [row] = await db
    .insert(commTemplates)
    .values({
      businessId,
      templateKey: input.templateKey,
      channel: input.channel,
      name: input.name,
      body: input.body,
      isActive: input.isActive,
    })
    .onConflictDoUpdate({
      target: [
        commTemplates.businessId,
        commTemplates.templateKey,
        commTemplates.channel,
      ],
      set: {
        name: input.name,
        body: input.body,
        isActive: input.isActive,
        updatedAt: new Date(),
      },
    })
    .returning();
  if (!row) throw new Error("Template upsert returned no row.");
  return row;
}

export async function renderTemplate(
  businessId: number,
  templateKey: string,
  channel: string,
  variables: Record<string, string | number>,
): Promise<string> {
  const [template] = await db
    .select()
    .from(commTemplates)
    .where(
      and(
        eq(commTemplates.businessId, businessId),
        eq(commTemplates.templateKey, templateKey),
        eq(commTemplates.channel, channel),
        eq(commTemplates.isActive, true),
      ),
    )
    .limit(1);
  const body = template?.body ?? DEFAULT_TEMPLATES[templateKey] ?? "{{body}}";
  return body.replace(/\{\{(\w+)\}\}/g, (_match, key: string) =>
    variables[key] !== undefined ? String(variables[key]) : `{{${key}}}`,
  );
}

// ---------------------------------------------------------------------------
// Provider rows
// ---------------------------------------------------------------------------

export async function listProviders(businessId: number) {
  const rows = await db
    .select()
    .from(commProviders)
    .where(eq(commProviders.businessId, businessId))
    .orderBy(commProviders.channel);
  return rows.map((row) => ({
    id: row.id,
    channel: row.channel,
    providerKey: row.providerKey,
    displayName: row.displayName,
    isDefault: row.isDefault,
    isActive: row.isActive,
    configPreview:
      row.configEncrypted !== null
        ? maskConfig(safeDecrypt(row.configEncrypted))
        : null,
  }));
}

function safeDecrypt(encrypted: string): Record<string, unknown> {
  try {
    return decryptConfig(encrypted);
  } catch {
    return { _error: "undecryptable" };
  }
}

export async function upsertProvider(
  businessId: number,
  input: {
    channel: string;
    providerKey: string;
    displayName?: string | null | undefined;
    config?: Record<string, unknown> | null | undefined;
    isDefault?: boolean | undefined;
    isActive?: boolean | undefined;
  },
) {
  if (!["sms", "whatsapp", "email"].includes(input.channel)) {
    throw new BadRequestError("Invalid channel.");
  }
  if (!["console", "generic_http", "whatsapp_cloud", "resend"].includes(input.providerKey)) {
    throw new BadRequestError("Unknown provider key.");
  }
  // One default per channel (partial unique index 0069): demote the
  // current default before promoting this provider.
  if (input.isDefault) {
    await db
      .update(commProviders)
      .set({ isDefault: false, updatedAt: new Date() })
      .where(
        and(
          eq(commProviders.businessId, businessId),
          eq(commProviders.channel, input.channel),
          eq(commProviders.isDefault, true),
        ),
      );
  }
  const [row] = await db
    .insert(commProviders)
    .values({
      businessId,
      channel: input.channel,
      providerKey: input.providerKey,
      displayName: input.displayName ?? null,
      configEncrypted:
        input.config !== null && input.config !== undefined
          ? encryptConfig(input.config)
          : null,
      isDefault: input.isDefault ?? false,
      isActive: input.isActive ?? true,
    })
    .onConflictDoUpdate({
      target: [
        commProviders.businessId,
        commProviders.channel,
        commProviders.providerKey,
      ],
      set: {
        ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
        // I3-005-family fix: an EXPLICIT null clears the stored config
        // (absent = leave unchanged) — previously config could never be
        // reset, so a wrong URL/key was permanent.
        ...(input.config !== undefined
          ? {
              configEncrypted:
                input.config === null ? null : encryptConfig(input.config),
            }
          : {}),
        ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        updatedAt: new Date(),
      },
    })
    .returning({ id: commProviders.id });
  if (!row) throw new Error("Provider upsert returned no row.");
  return row;
}

/**
 * Id-based provider edit (comms.manage): identity fields (channel,
 * providerKey) are immutable; config explicit-null clears. Audited —
 * metadata NEVER contains config values (they are secrets).
 */
export async function updateProviderById(
  businessId: number,
  providerId: number,
  actorUserId: number | null,
  input: {
    displayName?: string | null | undefined;
    config?: Record<string, unknown> | null | undefined;
    isDefault?: boolean | undefined;
    isActive?: boolean | undefined;
  },
) {
  const [existing] = await db
    .select()
    .from(commProviders)
    .where(
      and(
        eq(commProviders.businessId, businessId),
        eq(commProviders.id, providerId),
      ),
    )
    .limit(1);
  if (!existing) throw new NotFoundError("Provider not found.");
  if (input.isDefault) {
    await db
      .update(commProviders)
      .set({ isDefault: false, updatedAt: new Date() })
      .where(
        and(
          eq(commProviders.businessId, businessId),
          eq(commProviders.channel, existing.channel),
          eq(commProviders.isDefault, true),
          ne(commProviders.id, providerId),
        ),
      );
  }
  const [updated] = await db
    .update(commProviders)
    .set({
      ...(input.displayName !== undefined
        ? { displayName: input.displayName ?? null }
        : {}),
      ...(input.config !== undefined
        ? {
            configEncrypted:
              input.config === null ? null : encryptConfig(input.config),
          }
        : {}),
      ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
      ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(commProviders.businessId, businessId),
        eq(commProviders.id, providerId),
      ),
    )
    .returning({ id: commProviders.id });
  if (!updated) throw new NotFoundError("Provider not found.");
  recordAudit({
    businessId,
    actorUserId,
    action: "comms.provider_updated",
    entityType: "comm_provider",
    entityId: providerId,
    metadata: {
      channel: existing.channel,
      providerKey: existing.providerKey,
      configChanged: input.config !== undefined,
      configCleared: input.config === null,
      isDefault: input.isDefault,
      isActive: input.isActive,
    },
  });
  return updated;
}

/** Id-based provider removal (comms.manage). Audited. */
export async function deleteProviderById(
  businessId: number,
  providerId: number,
  actorUserId: number | null,
) {
  const [existing] = await db
    .select({
      channel: commProviders.channel,
      providerKey: commProviders.providerKey,
    })
    .from(commProviders)
    .where(
      and(
        eq(commProviders.businessId, businessId),
        eq(commProviders.id, providerId),
      ),
    )
    .limit(1);
  if (!existing) throw new NotFoundError("Provider not found.");
  await db
    .delete(commProviders)
    .where(
      and(
        eq(commProviders.businessId, businessId),
        eq(commProviders.id, providerId),
      ),
    );
  recordAudit({
    businessId,
    actorUserId,
    action: "comms.provider_deleted",
    entityType: "comm_provider",
    entityId: providerId,
    metadata: existing,
  });
}

/**
 * Removes a template OVERRIDE — renderTemplate falls back to the built-in
 * default. Built-in templates have no row and 404 here. Audited.
 */
export async function deleteTemplateById(
  businessId: number,
  templateId: number,
  actorUserId: number | null,
) {
  const [existing] = await db
    .select({
      templateKey: commTemplates.templateKey,
      channel: commTemplates.channel,
    })
    .from(commTemplates)
    .where(
      and(
        eq(commTemplates.businessId, businessId),
        eq(commTemplates.id, templateId),
      ),
    )
    .limit(1);
  if (!existing) throw new NotFoundError("Template not found.");
  await db
    .delete(commTemplates)
    .where(
      and(
        eq(commTemplates.businessId, businessId),
        eq(commTemplates.id, templateId),
      ),
    );
  recordAudit({
    businessId,
    actorUserId,
    action: "comms.template_deleted",
    entityType: "comm_template",
    entityId: templateId,
    metadata: existing,
  });
}

/**
 * Rotates the inbound webhook signing secret: the old secret stops working
 * immediately (providers must be pointed at the new one). Audited.
 */
export async function rotateWebhookSecret(
  businessId: number,
  actorUserId: number | null,
): Promise<string> {
  const secret = randomBytes(24).toString("hex");
  await db
    .insert(commSettings)
    .values({ businessId, webhookSecret: secret })
    .onConflictDoUpdate({
      target: commSettings.businessId,
      set: { webhookSecret: secret, updatedAt: new Date() },
    });
  recordAudit({
    businessId,
    actorUserId,
    action: "comms.webhook_secret_rotated",
    entityType: "comm_settings",
    entityId: businessId,
    metadata: {},
  });
  return secret;
}

async function defaultProviderFor(
  businessId: number,
  channel: string,
  executor: Tx | typeof db = db,
): Promise<{ providerKey: string; config: Record<string, unknown> | null } | null> {
  const [row] = await executor
    .select()
    .from(commProviders)
    .where(
      and(
        eq(commProviders.businessId, businessId),
        eq(commProviders.channel, channel),
        eq(commProviders.isDefault, true),
        eq(commProviders.isActive, true),
      ),
    )
    .limit(1);
  if (!row) return null;
  return {
    providerKey: row.providerKey,
    config: row.configEncrypted ? safeDecrypt(row.configEncrypted) : null,
  };
}

// ---------------------------------------------------------------------------
// Sending (queue → deliver), consent + caps
// ---------------------------------------------------------------------------

export interface SendInput {
  serviceBody?:string;
  businessId: number;
  channel: "sms" | "whatsapp" | "email";
  customerId?: number | null | undefined;
  recipient: string;
  templateKey: string;
  messageClass: "transactional" | "marketing";
  entityType?: string | null | undefined;
  entityId?: number | null | undefined;
  variables: Record<string, string | number>;
}

export interface SendOutcome {
  status: "sent" | "failed" | "skipped";
  reason?: string;
  messageId?: number;
}

function campaignProviderSupported(channel: string, key: string) {
  return (channel === "email" && key === "resend") || (channel === "sms" && key === "generic_http")
    || (key === "console" && process.env.INTEGRATION_TESTS === "1" && !env.isProduction);
}

export async function hasCampaignProvider(businessId: number, channel: string) {
  const provider = await defaultProviderFor(businessId, channel);
  return !!provider && campaignProviderSupported(channel, provider.providerKey)
    && (provider.providerKey === "console" || provider.config !== null);
}

/** Called with the campaign, audience and customer rows locked and a durable delivery claim. */
export async function deliverCampaignMessage(tx: Tx, input: {
  businessId: number; customerId: number; campaignId: number;
  channel: "email" | "sms" | "whatsapp"; recipient: string; subject: string; body: string;
}): Promise<{ outcome: "accepted" | "failed" | "uncertain" | "simulated"; messageId?: number; reason?: string }> {
  const provider = await defaultProviderFor(input.businessId, input.channel, tx);
  if (!provider || !campaignProviderSupported(input.channel, provider.providerKey)) {
    return { outcome: "failed", reason: "provider_unavailable" };
  }
  if (provider.providerKey === "console") return { outcome: "simulated" };
  const config = provider.config;
  if (!config) return { outcome: "failed", reason: "provider_unavailable" };
  let outcome: "accepted" | "uncertain";
  let providerMessageId: string | null = null;
  try {
    const signal = AbortSignal.timeout(8_000);
    const result = provider.providerKey === "resend"
      ? await deliverViaResend(config, input.recipient, input.subject, input.body, signal)
      : await deliverViaGenericHttp(config, input.recipient, input.body, signal);
    providerMessageId = String(result.providerMessageId ?? "").slice(0, 120) || null;
    outcome = "accepted";
  } catch {
    // A transport failure may happen after the provider accepted the message.
    outcome = "uncertain";
  }
  // The audience claim is committed before dispatch. Write the communications
  // log afterward so its customer FK cannot lock the POS customer during I/O.
  const [message] = await tx.insert(commMessages).values({
    businessId: input.businessId, customerId: input.customerId, entityType: "crm_campaign", entityId: input.campaignId,
    channel: input.channel, providerKey: provider.providerKey, recipient: input.recipient, messageClass: "marketing",
    templateKey: "crm_campaign", body: input.body, providerMessageId, status: outcome === "accepted" ? "sent" : "failed",
    sentAt: outcome === "accepted" ? new Date() : null, error: outcome === "uncertain" ? "Provider acceptance unconfirmed." : null,
  }).returning({ id: commMessages.id });
  if (!message) throw new Error("Campaign message insert failed.");
  return { outcome, messageId: message.id };
}

/** Per-customer daily cap + consent enforcement (master prompt F6-F). */
async function consentAndCapCheck(
  businessId: number,
  input: SendInput,
): Promise<string | null> {
  // O3-002: consent is recorded on the CUSTOMER. A marketing send with no
  // customerId has no consent basis to check — the pre-fix behavior checked
  // nothing and pushed unbounded unsolicited marketing. Fail closed.
  if (input.messageClass === "marketing" && !input.customerId) {
    return "marketing_consent_unverifiable";
  }
  if (input.customerId) {
    const [customer] = await db
      .select({
        marketingOptIn: customers.marketingOptIn,
        transactionalOptOut: customers.transactionalOptOut,
      })
      .from(customers)
      .where(
        and(
          eq(customers.id, input.customerId),
          eq(customers.businessId, businessId),
        ),
      )
      .limit(1);
    if (!customer) return "customer_not_found";
    if (input.messageClass === "marketing" && !customer.marketingOptIn) {
      return "marketing_not_opted_in";
    }
    if (
      input.messageClass === "transactional" &&
      customer.transactionalOptOut
    ) {
      return "transactional_opted_out";
    }
    const settings = await getCommSettingsWithDefaults(businessId);
    const [sentToday] = await db
      .select({ count: sql<string>`COUNT(*)` })
      .from(commMessages)
      .where(
        and(
          eq(commMessages.businessId, businessId),
          eq(commMessages.customerId, input.customerId),
          gte(commMessages.createdAt, new Date(new Date().setHours(0, 0, 0, 0))),
        ),
      );
    if (Number(sentToday?.count ?? 0) >= settings.dailyCapPerCustomer) {
      return "daily_cap_reached";
    }
  }
  return null;
}

/**
 * Queues a message (persist FIRST), then delivers best-effort. Skips
 * (with reason) on consent/cap violations. Never throws for delivery
 * failures — the failure lands on the row.
 */
export async function queueAndSend(input: SendInput): Promise<SendOutcome> {
  const skip = await consentAndCapCheck(input.businessId, input);
  if (skip) {
    return { status: "skipped", reason: skip };
  }
  const body = input.serviceBody ?? await renderTemplate(
    input.businessId,
    input.templateKey,
    input.channel,
    input.variables,
  );
  const [row] = await db
    .insert(commMessages)
    .values({
      businessId: input.businessId,
      channel: input.channel,
      recipient: input.recipient,
      ...(input.customerId ? { customerId: input.customerId } : {}),
      templateKey: input.templateKey,
      messageClass: input.messageClass,
      ...(input.entityType ? { entityType: input.entityType } : {}),
      ...(input.entityId ? { entityId: input.entityId } : {}),
      body,
      status: "queued",
    })
    .onConflictDoNothing()
    .returning({ id: commMessages.id });
  if (!row) return {status:"skipped",reason:"already_queued"};

  try {
    const provider = await defaultProviderFor(input.businessId, input.channel);
    const providerKey = provider?.providerKey ?? null;
    const config = provider?.config ?? null;
    // N3-001: "no usable provider" is a FAILED delivery, not a fake
    // "sent" — but an EXPLICITLY configured console provider (dev /
    // observability) is a legitimate delivery and stays "sent".
    if (providerKey === null) {
      await db
        .update(commMessages)
        .set({
          status: "failed",
          providerKey: "none",
          error:
            "No delivery provider is configured for this channel — the message was not sent.",
        })
        .where(eq(commMessages.id, row.id));
      return { status: "failed", reason: "no_provider_configured", messageId: row.id };
    }
    let result: DeliveryResult;
    if (providerKey === "console") {
      result = await deliverViaConsole(input.recipient, body, input.channel);
    } else if (providerKey === "whatsapp_cloud" && config) {
      result = await deliverViaWhatsappCloud(config, input.recipient, body);
    } else if (providerKey === "generic_http" && config) {
      result = await deliverViaGenericHttp(config, input.recipient, body);
    } else if (providerKey === "resend" && input.channel === "email" && config) {
      result = await deliverViaResend(
        config,
        input.recipient,
        String(input.variables.subject ?? "Message from your store"),
        body,
      );
    } else {
      // A provider row exists but is unusable (no config / channel
      // mismatch) — failed, never a silent console fallback.
      await db
        .update(commMessages)
        .set({
          status: "failed",
          providerKey,
          error: `Provider "${providerKey}" has no usable configuration for this channel.`,
        })
        .where(eq(commMessages.id, row.id));
      return { status: "failed", reason: "provider_not_configured", messageId: row.id };
    }
    await db
      .update(commMessages)
      .set({
        status: "sent",
        providerKey,
        providerMessageId: result.providerMessageId,
        sentAt: new Date(),
      })
      .where(eq(commMessages.id, row.id));
    return { status: "sent", messageId: row.id };
  } catch (err) {
    await db
      .update(commMessages)
      .set({
        status: "failed",
        error: err instanceof Error ? err.message.slice(0, 500) : "Delivery failed.",
        retryCount: sql`${commMessages.retryCount} + 1`,
      })
      .where(eq(commMessages.id, row.id));
    return { status: "failed", reason: "delivery_failed", messageId: row.id };
  }
}

/**
 * N3-001: failed deliveries used to be dead permanently (retryCount was
 * incremented but nothing ever consumed it). One provider-failure retry
 * window: rows that failed with a REAL provider (never the console
 * fallback, which cannot succeed on retry) older than 5 minutes, capped
 * per sweep, ordered oldest-first.
 */
const COMMS_RETRY_MAX_ATTEMPTS = 5;
const COMMS_RETRY_MIN_AGE_MS = 5 * 60_000;
const COMMS_RETRY_BATCH = 100;

export async function runCommsRetrySweep(): Promise<{
  retried: number;
  sent: number;
  stillFailed: number;
}> {
  const rows = await db
    .select()
    .from(commMessages)
    .where(
      and(
        eq(commMessages.status, "failed"),
        sql`${commMessages.entityType} IS DISTINCT FROM 'crm_campaign' and ${commMessages.entityType} is distinct from 'storefront_member'`,
        lt(commMessages.retryCount, COMMS_RETRY_MAX_ATTEMPTS),
        // Retry only rows that failed with a REAL provider — rows stamped
        // 'none' (nothing configured) or 'console' (dev delivery) can never
        // succeed on retry.
        sql`(${commMessages.providerKey} IS NOT NULL AND ${commMessages.providerKey} NOT IN ('none', 'console'))`,
        lte(
          commMessages.createdAt,
          new Date(Date.now() - COMMS_RETRY_MIN_AGE_MS),
        ),
      ),
    )
    .orderBy(asc(commMessages.id))
    .limit(COMMS_RETRY_BATCH);
  let sent = 0;
  let stillFailed = 0;
  for (const row of rows) {
    if (row.status !== "failed") continue;
    // Re-deliver exactly what failed: the stored body is already rendered,
    // consent was checked at queue time, and the idempotency of the outcome
    // is the provider's message id.
    try {
      const provider = await defaultProviderFor(row.businessId, row.channel);
      const providerKey = provider?.providerKey ?? null;
      const config = provider?.config ?? null;
      let result: DeliveryResult;
      if (providerKey === "whatsapp_cloud" && config) {
        result = await deliverViaWhatsappCloud(config, row.recipient, row.body);
      } else if (providerKey === "generic_http" && config) {
        result = await deliverViaGenericHttp(config, row.recipient, row.body);
      } else if (providerKey === "resend" && row.channel === "email" && config) {
        result = await deliverViaResend(config, row.recipient, row.body, row.body);
      } else {
        // Provider vanished/misconfigured since the failure — stays failed.
        await db
          .update(commMessages)
          .set({
            error:
              providerKey === null
                ? "No delivery provider is configured for this channel — the message was not sent."
                : `Provider "${providerKey}" has no usable configuration for this channel.`,
            retryCount: sql`${commMessages.retryCount} + 1`,
          })
          .where(eq(commMessages.id, row.id));
        stillFailed += 1;
        continue;
      }
      await db
        .update(commMessages)
        .set({
          status: "sent",
          providerKey,
          providerMessageId: result.providerMessageId,
          sentAt: new Date(),
          error: null,
        })
        .where(eq(commMessages.id, row.id));
      sent += 1;
    } catch (err) {
      await db
        .update(commMessages)
        .set({
          status: "failed",
          error: err instanceof Error ? err.message.slice(0, 500) : "Delivery failed.",
          retryCount: sql`${commMessages.retryCount} + 1`,
        })
        .where(eq(commMessages.id, row.id));
      stillFailed += 1;
    }
  }
  return { retried: rows.length, sent, stillFailed };
}

/** Manual send (comms.manage): receipts, reminders, custom notifications. */
export async function sendManualMessage(
  businessId: number,
  userId: number,
  input: SendInput & { reason?: string | undefined },
): Promise<SendOutcome> {
  const outcome = await queueAndSend(input);
  recordAudit({
    businessId,
    actorUserId: userId,
    action: "comms.manual_send",
    entityType: "comm_message",
    entityId: outcome.messageId ?? null,
    metadata: {
      channel: input.channel,
      templateKey: input.templateKey,
      status: outcome.status,
      reason: outcome.reason ?? input.reason ?? null,
    },
  });
  return outcome;
}

/** Queues the e-receipt after a sale when the business enables it. */
export async function sendSaleReceiptAfterSale(
  businessId: number,
  saleId: number,
): Promise<void> {
  const settings = await getCommSettingsWithDefaults(businessId);
  if (!settings.autoReceiptEnabled) return;
  // One e-receipt per sale, ever: retries, wiring changes and replayed
  // syncs must not double-message the customer. queueAndSend skips BEFORE
  // inserting on consent/cap violations, so a missing row means "not sent".
  const [existing] = await db
    .select({ id: commMessages.id })
    .from(commMessages)
    .where(
      and(
        eq(commMessages.businessId, businessId),
        eq(commMessages.entityType, "sale"),
        eq(commMessages.entityId, saleId),
        eq(commMessages.templateKey, "sale_receipt"),
      ),
    )
    .limit(1);
  if (existing) return;
  const [sale] = await db
    .select({
      customerId: sales.customerId,
      invoiceNumber: sales.invoiceNumber,
      finalTotal: sales.finalTotal,
      dueAmount: sales.dueAmount,
    })
    .from(sales)
    .where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)))
    .limit(1);
  if (!sale?.customerId) return;
  const [customer] = await db
    .select({ phone: customers.phone, email: customers.email })
    .from(customers)
    .where(eq(customers.id, sale.customerId))
    .limit(1);
  if (!customer) return;
  const channel: SendInput["channel"] = customer.phone ? "sms" : "email";
  const recipient = customer.phone ?? customer.email;
  if (!recipient) return;
  await queueAndSend({
    businessId,
    channel,
    customerId: sale.customerId,
    recipient,
    templateKey: "sale_receipt",
    messageClass: "transactional",
    entityType: "sale",
    entityId: saleId,
    variables: {
      invoiceNumber: sale.invoiceNumber ?? String(saleId),
      total: Number(sale.finalTotal ?? 0),
      due: Number(sale.dueAmount ?? 0),
      paid: Number(sale.finalTotal ?? 0) - Number(sale.dueAmount ?? 0),
    },
  }).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Sweeps: due reminders
// ---------------------------------------------------------------------------

export async function runDueReminderSweep(): Promise<{ sent: number }> {
  // Businesses with due reminders enabled.
  const enabled = await db
    .select({ businessId: commSettings.businessId })
    .from(commSettings)
    .where(eq(commSettings.dueRemindersEnabled, true));
  let sent = 0;
  for (const row of enabled) {
    // Customers with outstanding dues (sale-level due amount > 0).
    const dueSales = await db
      .select({
        id: sales.id,
        customerId: sales.customerId,
        invoiceNumber: sales.invoiceNumber,
        dueAmount: sales.dueAmount,
      })
      .from(sales)
      .where(
        and(
          eq(sales.businessId, row.businessId),
          sql`${sales.dueAmount} > 0`,
          eq(sales.status, "completed"),
        ),
      )
      // N3-003: the unordered cap always returned the same oldest PKs —
      // businesses with >200 due sales reminded only one frozen cohort.
      // Largest dues first; the next sweep reaches the rest.
      .orderBy(desc(sales.dueAmount))
      .limit(200);
    for (const sale of dueSales) {
      if (sale.customerId === null) continue;
      const [customer] = await db
        .select({
          name: customers.name,
          phone: customers.phone,
          email: customers.email,
          transactionalOptOut: customers.transactionalOptOut,
        })
        .from(customers)
        .where(eq(customers.id, sale.customerId))
        .limit(1);
      if (!customer || customer.transactionalOptOut) continue;
      // One reminder per customer per day.
      const [today] = await db
        .select({ count: sql<string>`COUNT(*)` })
        .from(commMessages)
        .where(
          and(
            eq(commMessages.businessId, row.businessId),
            eq(commMessages.customerId, sale.customerId),
            eq(commMessages.templateKey, "due_reminder"),
            gte(commMessages.createdAt, new Date(new Date().setHours(0, 0, 0, 0))),
          ),
        );
      if (Number(today?.count ?? 0) > 0) continue;
      const channel: SendInput["channel"] = customer.phone ? "sms" : "email";
      const recipient = customer.phone ?? customer.email;
      if (!recipient) continue;
      const outcome = await queueAndSend({
        businessId: row.businessId,
        channel,
        customerId: sale.customerId,
        recipient,
        templateKey: "due_reminder",
        messageClass: "transactional",
        entityType: "sale",
        entityId: sale.id,
        variables: {
          customerName: customer.name,
          invoiceNumber: sale.invoiceNumber ?? String(sale.id),
          due: Number(sale.dueAmount ?? 0),
        },
      }).catch(() => ({ status: "failed" as const }));
      if (outcome.status === "sent") sent += 1;
    }
  }
  return { sent };
}

// ---------------------------------------------------------------------------
// Delivery webhooks (HMAC-verified, idempotent)
// ---------------------------------------------------------------------------

export async function ensureWebhookSecret(businessId: number): Promise<string> {
  const current = await getCommSettings(businessId);
  if (current?.webhookSecret) return current.webhookSecret;
  const secret = randomBytes(24).toString("hex");
  await db
    .insert(commSettings)
    .values({ businessId, webhookSecret: secret })
    .onConflictDoUpdate({
      target: commSettings.businessId,
      set: { webhookSecret: secret, updatedAt: new Date() },
    });
  return secret;
}

export function verifyWebhookSignature(
  secret: string,
  rawBody: string,
  signature: string | undefined,
): boolean {
  if (!signature) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Idempotent status update by provider message id. */
export async function applyDeliveryWebhook(
  businessId: number,
  providerKey: string,
  providerMessageId: string,
  status: "sent" | "failed",
  error?: string | null,
): Promise<{ applied: boolean }> {
  const result = await db
    .update(commMessages)
    .set({
      status,
      ...(status === "sent" ? { sentAt: new Date() } : {}),
      ...(error ? { error: error.slice(0, 500) } : {}),
    })
    .where(
      and(
        eq(commMessages.businessId, businessId),
        eq(commMessages.providerKey, providerKey),
        eq(commMessages.providerMessageId, providerMessageId),
        // Idempotency: only transition forward from queued/failed→sent once.
        sql`${commMessages.status} <> 'sent'`,
      ),
    )
    .returning({ id: commMessages.id });
  return { applied: result.length > 0 };
}

// ---------------------------------------------------------------------------
// Message log reads
// ---------------------------------------------------------------------------

export async function listMessages(
  businessId: number,
  filters: {
    status?: string;
    channel?: string;
    customerId?: number;
    limit?: number;
    offset?: number;
  },
) {
  const conditions = [eq(commMessages.businessId, businessId)];
  if (filters.status) {
    conditions.push(sql`${commMessages.status} = ${filters.status}::comm_message_status`);
  }
  if (filters.channel) conditions.push(eq(commMessages.channel, filters.channel));
  if (filters.customerId) {
    conditions.push(eq(commMessages.customerId, filters.customerId));
  }
  const where = and(...conditions);
  const rows = await db
    .select()
    .from(commMessages)
    .where(where)
    .orderBy(desc(commMessages.id))
    .limit(Math.min(filters.limit ?? 50, 200))
    .offset(Math.max(filters.offset ?? 0, 0));
  const [counted] = await db
    .select({ total: sql<string>`COUNT(*)` })
    .from(commMessages)
    .where(where);
  return { rows, total: Number(counted?.total ?? 0) };
}
