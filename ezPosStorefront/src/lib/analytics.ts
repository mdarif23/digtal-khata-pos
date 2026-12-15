type Action = "visit" | "product_view" | "add_to_cart" | "checkout_start";

// Store-scoped tab session. No customer attributes or URL data leave the client.
const memory = new Map<number, string>();
export function sessionFor(storefrontId: number): string | undefined {
  if (typeof window === "undefined" || !globalThis.crypto?.randomUUID) return;
  const key = "ezpos:visit:" + storefrontId;
  let session = memory.get(storefrontId);
  if (session) return session;
  try {
    const stored = window.sessionStorage.getItem(key);
    if (stored && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(stored)) session = stored;
  } catch { /* Private browsing may disallow storage. */ }
  session ??= crypto.randomUUID();
  memory.set(storefrontId, session);
  try { window.sessionStorage.setItem(key, session); } catch { /* Use memory. */ }
  return session;
}

export function track(storefrontId: number, eventType: Action, productId?: number) {
  const visitorRef = sessionFor(storefrontId);
  if (!visitorRef) return;
  void fetch("/api/analytics", {
    method: "POST", headers: { "Content-Type": "application/json" }, keepalive: true,
    body: JSON.stringify({ storefrontId, eventType, productId, visitorRef, eventId: crypto.randomUUID() }),
  }).catch(() => undefined);
}
