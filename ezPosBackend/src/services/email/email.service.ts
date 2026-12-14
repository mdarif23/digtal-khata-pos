import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { env } from "../../config/env.js";

/**
 * Email delivery with a provider abstraction. Transactional flows call
 * `sendEmail`, which NEVER throws — an email outage must not fail
 * registration or password reset; the caller's own logging plus the
 * returned result surface problems.
 *
 * Providers:
 * - "console" (default): logs a redacted summary. Development mode — the log
 *   is explicit that nothing was sent, so we never pretend delivery happened.
 * - "resend": POSTs to the Resend HTTP API (no SDK dependency).
 * - "none": discards (e.g. test environments that assert DB state instead).
 */

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /**
   * Base64 attachment for providers that support it (Resend). Optional so
   * every existing transactional caller stays unchanged.
   */
  attachments?: { filename: string; content: string }[];
}

export interface EmailDeliveryResult {
  ok: boolean;
  provider: string;
  /** Provider message id when the provider returned one (Resend). */
  messageId?: string | null;
  error?: string;
}

if (env.emailProvider === "resend" && (!env.resendApiKey || !env.emailFrom)) {
  throw new Error(
    "EMAIL_PROVIDER=resend requires RESEND_API_KEY and EMAIL_FROM to be configured.",
  );
}

async function sendWithResend(message: EmailMessage): Promise<EmailDeliveryResult> {
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: `Bearer ${env.resendApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: env.emailFrom,
        to: [message.to],
        subject: message.subject,
        html: message.html,
        text: message.text,
        ...(message.attachments?.length
          ? { attachments: message.attachments }
          : {}),
      }),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      return {
        ok: false,
        provider: "resend",
        error: `Resend responded ${response.status}: ${body.slice(0, 300)}`,
      };
    }
    // Support the HTTP response and wrapped provider responses.
    const payload = (await response.json().catch(() => null)) as {
      id?: string;
      data?: { id?: string };
    } | null;
    const id = payload?.id ?? payload?.data?.id;
    if (typeof id !== "string" || !id.trim()) {
      return { ok: false, provider: "resend", error: "Email provider did not acknowledge the message." };
    }
    return { ok: true, provider: "resend", messageId: id };
  } catch (err) {
    return {
      ok: false,
      provider: "resend",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function sendWithConsole(message: EmailMessage): Promise<EmailDeliveryResult> {
  // Optional local QA inbox. Never write production mail, customer addresses
  // or verification links into logs, the public web root or browser responses.
  const dir = process.env.EMAIL_PREVIEW_DIR?.trim();
  if (!env.isProduction && dir && isAbsolute(dir) && /@example\.test$/i.test(message.to)) {
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(join(dir, randomUUID() + ".json"), JSON.stringify(message), {
        flag: "wx", mode: 0o600,
      });
    } catch {
      return { ok: false, provider: "console", error: "Local preview unavailable." };
    }
  }
  console.info("EMAIL (console provider — NOT sent)");
  return { ok: true, provider: "console", messageId: null };
}

export async function sendEmail(
  message: EmailMessage,
): Promise<EmailDeliveryResult> {
  switch (env.emailProvider) {
    case "resend":
      return sendWithResend(message);
    case "none":
      return { ok: true, provider: "none" };
    case "console":
    default:
      return sendWithConsole(message);
  }
}

// A console preview or a discarded test email never reaches an inbox.
export function verificationDelivery(result: EmailDeliveryResult) {
  if (!result.ok) return "failed";
  return result.provider === "resend" && result.messageId
    ? "accepted"
    : "unavailable";
}
