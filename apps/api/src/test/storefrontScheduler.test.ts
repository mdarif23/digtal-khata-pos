import { it } from "node:test";
import assert from "node:assert/strict";
import { independentSweep, SweepQueue } from "../jobs/independentSweep.js";

it("keeps slow providers independent, blocks overlap, and resumes after rejection", async () => {
  let attempts = 0,
    holds = 0;
  const failures: string[] = [];
  const gate = Promise.withResolvers<void>();
  const notices = independentSweep(
    "notices",
    async () => {
      if (++attempts === 1) await gate.promise;
    },
    (name) => failures.push(name),
  );
  const deadlines = independentSweep("deadlines", async () => {
    holds++;
  });
  const pending = notices();
  await deadlines();
  await notices();
  assert.equal(attempts, 1);
  assert.equal(holds, 1);
  gate.reject(Error("offline"));
  await pending;
  assert.deepEqual(failures, ["notices"]);
  await notices();
  assert.equal(attempts, 2);
});

it("bounds concurrent sweeps, coalesces queued ticks, and releases a failed job's slot", async t => {
  const failure = t.mock.method(console, "error", () => {});
  const queue = new SweepQueue(2);
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const started: number[] = [];
  const tasks = [0, 1, 2, 3].map(id => queue.register(String(id), async () => {
    started.push(id);
    await gates[id]?.promise;
  }));
  const batch = tasks.map(run => run());
  await Promise.all(tasks.map(run => run()));
  assert.deepEqual(started, [0, 1]);
  assert.equal(queue.stats().queued, 2);
  gates[1]!.reject(Object.assign(new Error("private details"), { code: "ETIMEDOUT" }));
  // Job 0 stays blocked. Jobs 2 and 3 must both finish through the
  // slot released by job 1, independently of microtask ordering.
  await Promise.all(batch.slice(1));
  assert.deepEqual(started, [0, 1, 2, 3]);
  assert.deepEqual(failure.mock.calls[0]?.arguments, [
    "Scheduled sweep failed", { name: "1", code: "ETIMEDOUT" },
  ]);
  gates[0]!.resolve();
  await Promise.all(batch);
  assert.deepEqual(queue.stats(), { limit: 2, running: [], queued: 0, oldestRunMs: 0, oldestWaitMs: 0 });
});

it("bounds boot and hourly bursts, keeps deadlines independent, and cancels queued work on stop", async t => {
  // Replace all registered jobs before importing the scheduler. This exercises
  // the real registration and timer paths without making any database calls.
  Object.assign(process.env, {
    JOBS_ENABLED: "true", JOBS_INTERVAL_MINUTES: "60", LOSS_PREVENTION_INTERVAL_SECONDS: "60",
    DB_POOL_MAX: "10", AI_ASSISTANT_MOCK_ENABLED: "0", NODE_ENV: "test",
    AUTH_JWT_SECRET: "scheduler-test-secret-used-only-in-this-process",
    DATABASE_URL: "postgresql://127.0.0.1:1/ezpos_test",
  });
  const gate = Promise.withResolvers<void>();
  const deadlines = Promise.withResolvers<void>();
  const started: string[] = [];
  const original = SweepQueue.prototype.register;
  t.mock.method(SweepQueue.prototype, "register", function (this: SweepQueue, name: string) {
    return original.call(this, name, async () => {
      started.push(name);
      await (name.endsWith("deadlines") ? deadlines : gate).promise;
    });
  });
  const { startScheduler, stopScheduler, schedulerStats } = await import("../jobs/scheduler.js");
  t.mock.timers.enable({ apis: ["setInterval"] });
  try {
    startScheduler();
    startScheduler();
    const boot = schedulerStats();
    assert.equal(started.length, 6);
    assert.equal(boot.maintenance.queued + boot.sync.queued + boot.deadlines.queued, 11);
    t.mock.timers.tick(3_600_000);
    const peak = schedulerStats();
    assert.equal(started.length, 6);
    assert.equal(peak.maintenance.queued + peak.sync.queued + peak.deadlines.queued, 34);
    deadlines.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(schedulerStats().deadlines.running, ["channel holds", "loss prevention"]);
    assert.deepEqual(schedulerStats().sync.running, boot.sync.running);
    stopScheduler();
    assert.equal(schedulerStats().enabled, false);
    assert.equal(schedulerStats().maintenance.queued, 0);
    assert.equal(schedulerStats().sync.queued, 0);
    gate.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    t.mock.timers.tick(3_600_000);
    assert.equal(started.length, 8);
    assert.deepEqual(schedulerStats().sync.running, []);
  } finally {
    stopScheduler();
    deadlines.resolve();
    gate.resolve();
  }
});
