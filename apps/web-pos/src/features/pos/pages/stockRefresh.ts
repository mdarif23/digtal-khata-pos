// Desktop has no realtime channel. Keep the idle catalog fresh even when
// another window is in front, and recheck on return or reconnection.
export function watchStock(desktop: boolean, refresh: () => void) {
  const tick = () => {
    if (desktop || document.visibilityState === "visible") refresh();
  };
  const timer = window.setInterval(tick, desktop ? 5000 : 20000);
  window.addEventListener("focus", tick);
  window.addEventListener("online", tick);
  document.addEventListener("visibilitychange", tick);
  return () => {
    window.clearInterval(timer);
    window.removeEventListener("focus", tick);
    window.removeEventListener("online", tick);
    document.removeEventListener("visibilitychange", tick);
  };
}
