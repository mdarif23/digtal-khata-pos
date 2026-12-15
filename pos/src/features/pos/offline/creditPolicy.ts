import api from "../../../api/axios.js";

// The policy belongs to the backend serving this register. Cash remains
// available if storage is unavailable or the server cannot be reached.
function key() {
  return "ezpos.creditPaused:" + (api.defaults?.baseURL ?? "same-origin");
}

let current: boolean | undefined;

export function creditPausedAtRegister(): boolean | undefined {
  if (current !== undefined) return current;
  try {
    const saved = localStorage.getItem(key());
    if (saved === "true" || saved === "false") return saved === "true";
  } catch { /* storage disabled */ }
  return undefined;
}

export function rememberCreditPolicy(paused: boolean) {
  current = paused;
  try { localStorage.setItem(key(), String(paused)); } catch { /* session only */ }
}
