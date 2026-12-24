import { act, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WindowsStockAge, recoveryLabels } from "../WindowsRecovery";
import { persistCartDebounced } from "../../../offline/cartPersistence";
import { useDesktopDraft, restoredDraft } from "../../../offline/desktopDraft";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("checkpoints without a timer and reports failed storage until retry", () => {
  const checkpointCart = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  vi.stubGlobal("ezposDesktop", { checkpointCart });
  const { result } = renderHook(useDesktopDraft);
  act(() => restoredDraft());
  expect(result.current).toBe("restored");
  act(() => persistCartDebounced([], null));
  expect(checkpointCart).toHaveBeenCalledWith([], null);
  expect(result.current).toBe("failed");
  act(() => persistCartDebounced([], null));
  expect(result.current).toBe("normal");
});

it("lists pending and reserved offline baskets separately", () => {
  const message = recoveryLabels({
    sale: false, foreignSale: true, office: false, trade: false,
    stock: false, register: true, offline: 2, reserved: 1,
  });
  expect(message).toContain("different sign-in");
  expect(message).toContain("Register");
  expect(message).toContain("2 to sync");
  expect(message).toContain("1 reserved");
});

it("warns on unknown, failed or stale refreshes, even without new results", () => {
  vi.useFakeTimers();
  const { rerender } = render(<WindowsStockAge checkedAt={undefined} failed={false}/>);
  expect(screen.getByRole("alert").textContent).toContain("Stock unverified");
  const checkedAt = Date.now();
  rerender(<WindowsStockAge checkedAt={checkedAt} failed={true}/>);
  expect(screen.getByRole("alert").textContent).toContain("Reconnect");
  rerender(<WindowsStockAge checkedAt={checkedAt} failed={false}/>);
  expect(screen.getByRole("status").textContent).toContain("Stock checked");
  act(() => vi.advanceTimersByTime(315000));
  expect(screen.getByRole("alert").textContent).toContain("Reconnect");
});
