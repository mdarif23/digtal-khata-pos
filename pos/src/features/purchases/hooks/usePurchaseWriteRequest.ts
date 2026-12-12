import { isAxiosError } from "axios";
import { useState } from "react";
import { useSessionStore, type SessionState } from "@/auth/sessionStore";
import { createRequestUuid } from "@/lib/createRequestUuid";

export type PurchaseWriteRequest<T> = T & { idempotencyKey: string };

function storageKey(operation: string, session: SessionState) {
  return `ezpos:pending-purchase:${session.user?.id}:${session.businessId}:${session.activeLocationId}:${operation}`;
}

export function usePurchaseWriteRequest<T extends object>(operation: string) {
  const key = useSessionStore((session) => storageKey(operation, session));
  const [saved, setSaved] = useState<{ key: string; request: PurchaseWriteRequest<T> | null }>();
  let pending = saved?.key === key ? saved.request : null;
  if (saved?.key !== key) {
    try {
      const raw = sessionStorage.getItem(key);
      if (raw) pending = JSON.parse(raw) as PurchaseWriteRequest<T>;
    } catch {
      // A new write still has to save its key before it can be sent.
    }
  }

  function remember(request: PurchaseWriteRequest<T>) {
    if (key !== storageKey(operation, useSessionStore.getState())) {
      throw new Error("Return to the original business and location to retry this submission.");
    }
    try {
      sessionStorage.setItem(key, JSON.stringify(request));
    } catch {
      throw new Error("This tab could not save the submission for retry. Enable browser session storage and try again.");
    }
    setSaved({ key, request });
  }

  function prepare(data: T): PurchaseWriteRequest<T> {
    return { ...data, idempotencyKey: createRequestUuid() };
  }

  function clear() {
    try {
      sessionStorage.removeItem(key);
    } catch {
      // If a stored copy survives, replaying its key is still safe.
    }
    setSaved({ key, request: null });
  }

  return { pending, prepare, remember, clear };
}

export function purchaseWriteWasRejected(error: unknown, retry: boolean) {
  if (!isAxiosError<{ code?: string }>(error)) return false;
  const status = error.response?.status;
  if (error.response?.data?.code === "PURCHASE_REQUEST_CONFLICT") return false;
  if (retry) return status === 400 || status === 422;
  return status !== undefined && status >= 400 && status < 500 && ![401, 408, 425, 429].includes(status);
}
