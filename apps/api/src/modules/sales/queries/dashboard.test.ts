import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { readDashboardSections } from "./dashboard.js";

test("dashboard bounds concurrent queries for small and large pools and preserves all sections", async () => {
  for (const [poolSize, limit] of [[1, 1], [4, 1], [6, 2], [10, 3], [30, 3]] as const) {
    let active = 0;
    let peak = 0;
    const sections = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [
      "card" + index,
      async () => {
        peak = Math.max(peak, ++active);
        await setImmediate();
        active--;
        return { rows: [index] };
      },
    ]));
    const data = await readDashboardSections(sections, undefined, poolSize);
    assert.equal(peak, limit);
    for (let i = 0; i < 17; i++) assert.deepEqual(data["card" + i], [i]);
  }
});

test("dashboard stops launching reads after a failure or disconnect", async () => {
  for (const disconnect of [false, true]) {
    const controller = new AbortController();
    let started = 0;
    const queued = async () => {
      started++;
      await setImmediate();
      return { rows: [] };
    };
    const data = readDashboardSections({
      first: async () => {
        if (!disconnect) throw new Error("failed query");
        controller.abort();
        return { rows: [] };
      },
      second: queued,
      third: queued,
      fourth: queued,
    }, controller.signal, 6);
    await assert.rejects(data, disconnect ? /aborted/i : /failed query/);
    await setImmediate();
    assert.equal(started, disconnect ? 0 : 1);
  }
});
