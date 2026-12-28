import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WindowsOfflineCash } from "../WindowsOfflineCash";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("retries only saved receipts, backs off and stops after confirmation", async () => {
  vi.useFakeTimers();
  const pending = [{key: "saved", state: "pending"}];
  const calls: string[] = [];
  const offlineCash = vi.fn(async ({action}: {action: string}) => {
    calls.push(action);
    if (action === "list") return pending;
    if (calls.length === 1) throw Error("Test outage");
    return [{key:"saved",state:"confirmed"}];
  });
  vi.stubGlobal("ezposDesktop", {offlineCash});
  const props = {online:true, adjusted:false, reset:vi.fn(), refresh:vi.fn()};
  const view = render(<WindowsOfflineCash {...props} blocked={false}/>);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(calls).toEqual(["sync","list"]);
  view.rerender(<WindowsOfflineCash {...props} blocked/>);
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  expect(calls).toHaveLength(2);
  view.rerender(<WindowsOfflineCash {...props} blocked={false}/>);
  await act(async () => { await vi.advanceTimersByTimeAsync(19999); });
  expect(calls).toHaveLength(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  await act(async () => { await vi.advanceTimersByTimeAsync(120000); });
  expect(calls).toEqual(["sync","list","sync"]);
  expect(props.refresh).toHaveBeenCalledTimes(1);
  expect(props.reset).not.toHaveBeenCalled();
});
