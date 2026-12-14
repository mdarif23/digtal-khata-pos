import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../../config/env.js";

// Opaque proof of a particular pricing snapshot. Only the expiry and a MAC
// travel with the buyer. No customer or credential data is embedded.
export function quoteReceipt(keyId: number, cart: unknown) {
  const sign = (expires: number, snapshot: unknown) =>
    createHmac("sha256", env.jwtSecret)
      .update("ezpos/storefront-quote/v2\0")
      .update(JSON.stringify([keyId, cart, expires, snapshot]))
      .digest("base64url");
  return {
    issue(snapshot: unknown, now = Date.now()) {
      const expires = now + 10 * 60_000;
      return {
        quoteToken: expires + "." + sign(expires, snapshot),
        quoteExpiresAt: new Date(expires).toISOString(),
      };
    },
    matches(token: string | undefined, snapshot: unknown, now = Date.now()) {
      const [stamp, signature, extra] = (token ?? "").split(".");
      const expires = Number(stamp);
      if (!signature || extra !== undefined || !Number.isSafeInteger(expires) || expires <= now)
        return false;
      const expected = Buffer.from(sign(expires, snapshot)),
        provided = Buffer.from(signature);
      return provided.length === expected.length && timingSafeEqual(provided, expected);
    },
  };
}
