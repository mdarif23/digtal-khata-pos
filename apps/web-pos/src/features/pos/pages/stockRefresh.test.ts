// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { watchStock } from "./stockRefresh.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("refreshes a background Windows register and stops on unmount", () => {
  vi.useFakeTimers();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const refresh = vi.fn();
  const stop = watchStock(true, refresh);
  vi.advanceTimersByTime(5000);
  expect(refresh).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new Event("online"));
  window.dispatchEvent(new Event("focus"));
  expect(refresh).toHaveBeenCalledTimes(3);
  stop();
  vi.advanceTimersByTime(20000);
  window.dispatchEvent(new Event("focus"));
  window.dispatchEvent(new Event("online"));
  document.dispatchEvent(new Event("visibilitychange"));
  expect(refresh).toHaveBeenCalledTimes(3);
});

it("keeps browser polling in visible tabs and catches up immediately on return", () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const refresh = vi.fn();
  const stop = watchStock(false, refresh);
  vi.advanceTimersByTime(20000);
  expect(refresh).not.toHaveBeenCalled();
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  expect(refresh).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(20000);
  expect(refresh).toHaveBeenCalledTimes(2);
  stop();
});
