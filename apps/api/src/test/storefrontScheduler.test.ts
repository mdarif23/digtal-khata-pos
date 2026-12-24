import { it } from "node:test";
import assert from "node:assert/strict";
import { independentSweep } from "../jobs/independentSweep.js";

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
