import { env } from "../../config/env.js";

/**
 * Email delivery with a provider abstraction. Transactional flows call
 * `sendEmail`, which NEVER throws — an email outage must not fail
 * registration or password reset; the caller's own logging plus the
 * returned result surface problems.
 *
 * Providers:
 * - "console" (default): logs the full message. Development mode — the log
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
    // Resend answers { data: { id } } — captured so callers can log/track
    // the provider message id.
    const payload = (await response.json().catch(() => null)) as {
      data?: { id?: string };
    } | null;
    return { ok: true, provider: "resend", messageId: payload?.data?.id ?? null };
  } catch (err) {
    return {
      ok: false,
      provider: "resend",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function sendWithConsole(message: EmailMessage): EmailDeliveryResult {
  // Deliberately loud: this mode exists so developers see exactly what
  // WOULD be delivered. It never claims the email was sent.
  console.info(
    [
      "--- EMAIL (console provider — NOT sent) ---",
      `To: ${message.to}`,
      `Subject: ${message.subject}`,
      `Text: ${message.text}`,
      `Attachments: ${message.attachments?.length ?? 0}`,
      "-------------------------------------------",
    ].join("\n"),
  );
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
