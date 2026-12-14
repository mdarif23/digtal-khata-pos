import "server-only";
import { createHmac } from "node:crypto";

function credentials() {
  const origin = new URL(process.env.EZPOS_API_URL || "");
  const key = process.env.EZPOS_SECRET_KEY || "";
  const local =
    origin.protocol === "http:" &&
    ["localhost", "127.0.0.1"].includes(origin.hostname);
  if (
    (!local && origin.protocol !== "https:") ||
    !/^ezpos_sk_[a-f0-9]{48}$/.test(key)
  )
    throw new Error("Check sandbox settings");
  return { origin: origin.origin, key };
}

export function receipt(orderId: number) {
  return createHmac("sha256", credentials().key)
    .update("sandbox-receipt:" + orderId)
    .digest("base64url");
}

export class StoreError extends Error {
  constructor(public status: number) {
    super("Sandbox request failed");
  }
}

export async function sandbox(path: string, body?: object, reference?: string) {
  const { origin, key } = credentials();
  const response = await fetch(origin + "/api/v2/storefront/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: "Bearer " + key,
      "X-Ezpos-Environment": "sandbox",
      "Content-Type": "application/json",
      ...(reference ? { "Idempotency-Key": reference } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new StoreError(response.status);
  const result = await response.json();
  if (result.sandbox !== true || !result.success) throw new StoreError(502);
  return result;
}
