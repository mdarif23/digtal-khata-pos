/**
 * Terminal binding (multi-terminal Phase 1).
 *
 * A POS PC claims one registered terminal ("this browser IS Counter 2").
 * The binding is a convenience + attribution key, NOT a credential: the
 * user's session authorizes every request, and the backend re-validates the
 * terminal (business, location, active) on each sale. Revoked terminals are
 * rejected server-side with TERMINAL_REVOKED regardless of what is stored
 * here.
 *
 * Stored per user+business (same shape as the active-location key) so a
 * shared device never inherits another context's binding. Purposely
 * dependency-free — both the axios interceptor and the offline IndexedDB
 * scope read this module synchronously.
 */

const TERMINAL_KEY = "ezpos-terminal";

let current: { user: number | string; business: number | string; terminalId: number | null } = {
  user: "anon",
  business: "none",
  terminalId: null,
};

// Enrolled stations are branch-specific. Only this public ID is persisted.
// The independent HttpOnly cookie proves enrollment to the backend.
let stationKey: string | null = null;

export function rememberStation(id: number | null) {
  if (!stationKey) throw new Error("Select a branch before registering this PC.");
  if (id === null) localStorage.removeItem(stationKey);
  else localStorage.setItem(stationKey, String(id));
  current = { ...current, terminalId: id };
}

/** Call once per session bootstrap (before cart restore). */
export function bindTerminalScope(
  user: number | string,
  business: number | string,
  locationId?: number | null,
  api = "",
  store = false,
): void {
  const previousKey = stationKey;
  stationKey = locationId ? `ezpos.station.${api}.${business}.${locationId}` : null;
  let registered: number | null = null;
  try {
    const id = stationKey && Number(localStorage.getItem(stationKey));
    if (id && Number.isSafeInteger(id) && id > 0) registered = id;
  } catch { /* keep existing cloud attribution */ }
  const terminalId = registered ?? (store ? null : readPersistedTerminalId(user, business));
  // A silent token rotation for this same register keeps the current opt-in.
  if (previousKey !== stationKey || current.user !== user || current.business !== business || current.terminalId !== terminalId)
    current = { user, business, terminalId };
}

export function clearTerminalScope() {
  stationKey = null;
  current = { user: "anon", business: "none", terminalId: null };
}

// Explicit rebinds replace this identity even for the same terminal number.
export function currentDrawerBinding() {
  return stationKey && current.terminalId && current.user !== "anon" && current.business !== "none"
    ? current as Readonly<typeof current> : null;
}

/** The terminal bound to THIS session, if any — sent as X-Terminal-Id. */
export function currentTerminalId(): number | null {
  return globalThis.window?.ezposDesktop?.terminalId ?? current.terminalId;
}

export function readPersistedTerminalId(
  user: number | string,
  business: number | string,
): number | null {
  try {
    const raw = localStorage.getItem(TERMINAL_KEY);
    if (raw === null) return null;
    const match = /^u(.+)b(.+)t(\d+)$/.exec(raw);
    if (!match) return null;
    if (String(match[1]) !== String(user) || String(match[2]) !== String(business)) {
      return null;
    }
    return Number(match[3]);
  } catch {
    return null;
  }
}

/** Persists the binding for this user/business pair (null clears it). */
export function persistTerminalBinding(
  user: number | string,
  business: number | string,
  terminalId: number | null,
): void {
  current = { user, business, terminalId };
  try {
    if (terminalId === null) {
      localStorage.removeItem(TERMINAL_KEY);
      if (stationKey) localStorage.removeItem(stationKey);
    } else {
      localStorage.setItem(TERMINAL_KEY, `u${user}b${business}t${terminalId}`);
    }
  } catch {
    // localStorage unavailable — the binding still applies for this session.
  }
}
