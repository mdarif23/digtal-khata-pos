import assert from "node:assert/strict";
import { test } from "node:test";
import { ConflictError, ForbiddenError } from "../../utils/handleError.js";
import { resolveCaseTransition } from "./investigation.policy.js";

test("investigations progress through review before a closing outcome is recorded", () => {
  assert.throws(() => resolveCaseTransition("open", { action: "close", outcome: "false_positive" }, false), ConflictError);
  assert.deepEqual(resolveCaseTransition("open", { action: "review" }, false), {
    status: "under_review", outcome: null,
  });
  assert.deepEqual(resolveCaseTransition("under_review", { action: "escalate" }, false), {
    status: "escalated", outcome: null,
  });
  assert.deepEqual(resolveCaseTransition("escalated", { action: "close", outcome: "operational_error" }, false), {
    status: "closed", outcome: "operational_error",
  });
});

test("confirming fraud requires authorization even after escalation", () => {
  const decision = { action: "close", outcome: "confirmed_fraud" } as const;
  assert.throws(() => resolveCaseTransition("escalated", decision, false), ForbiddenError);
  assert.deepEqual(resolveCaseTransition("escalated", decision, true), {
    status: "closed", outcome: "confirmed_fraud",
  });
});

test("a closed investigation must be reopened before a replacement decision", () => {
  assert.throws(() => resolveCaseTransition("closed", { action: "close", outcome: "false_positive" }, true), ConflictError);
  assert.deepEqual(resolveCaseTransition("closed", { action: "reopen" }, false), {
    status: "under_review", outcome: null,
  });
});
