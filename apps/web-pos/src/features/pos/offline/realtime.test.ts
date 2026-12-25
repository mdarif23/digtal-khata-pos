import { afterEach, expect, it, vi } from "vitest";
import { useRealtimeStore } from "./realtime.js";

const post = vi.hoisted(() => vi.fn());
vi.mock("../../../api/axios.js", () => ({ default: { post, defaults: { baseURL: "/api" } } }));

class Stream {
  static opened: Stream[] = [];
  constructor(readonly url: string) { Stream.opened.push(this); }
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
  close = vi.fn();
}

const state = useRealtimeStore.getState;
afterEach(() => {
  state().stop();
  post.mockReset();
  Stream.opened = [];
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("ignores a late ticket after leaving and cancels reconnects on unmount", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", Stream);
  let resolve!: (value: unknown) => void;
  post.mockReturnValueOnce(new Promise(done => { resolve = done; }))
    .mockResolvedValue({ data: { data: { ticket: "fresh" } } });
  state().start();
  state().start();
  expect(post).toHaveBeenCalledTimes(1);
  state().stop();
  expect(post.mock.calls[0]![2].signal.aborted).toBe(true);
  state().start();
  resolve({ data: { data: { ticket: "late" } } });
  await vi.advanceTimersByTimeAsync(0);
  expect(Stream.opened.map(s => s.url)).toEqual(["/api/realtime/stream?ticket=fresh"]);
  const first = Stream.opened[0]!;
  first.onopen!();
  const revision = state().stockRevision;
  first.onmessage!({ data: JSON.stringify({ kind: "sale.created" }) });
  expect(state().stockRevision).toBe(revision + 1);
  first.onerror!();
  expect(first.close).toHaveBeenCalledOnce();
  expect(state().connected).toBe(false);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(Stream.opened).toHaveLength(2);
  const second = Stream.opened[1]!;
  second.onopen!();
  expect(state().connected).toBe(true);
  second.onerror!();
  state().stop();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(post).toHaveBeenCalledTimes(3);
  expect(second.close).toHaveBeenCalledOnce();
  expect(state().connected).toBe(false);
});
