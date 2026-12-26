import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LoopBreaker, normalizeErrorSignature } from "./loopBreaker.js";

describe("LoopBreaker", () => {
  it("normalizes volatile line numbers and timestamps into identical signatures", () => {
    const sigA = normalizeErrorSignature(
      "run_command",
      "2026-12-26T10:00:01Z src/app.ts:12:4 TS2322: Type 'string' is not assignable to type 'number' in 120ms"
    );
    const sigB = normalizeErrorSignature(
      "run_command",
      "2026-12-26T10:00:09Z src/app.ts:44:9 TS2322: Type 'string' is not assignable to type 'number' in 88ms"
    );
    assert.equal(sigA, sigB);
  });

  it("triggers LoopPausePayload on 2nd consecutive identical failure and resets cleanly", () => {
    const breaker = new LoopBreaker();

    const first = breaker.recordToolResult("s1", "run_command", false, "Exit code 1\nCannot find module 'foo'", "cp-1");
    assert.equal(first, null);

    const second = breaker.recordToolResult("s1", "run_command", false, "Exit code 1\nCannot find module 'foo'", "cp-1");
    assert.ok(second);
    assert.equal(second.strikeCount, 2);
    assert.equal(second.suggestedEscalationModelId, "9router/auto-coding");
    assert.equal(second.lastCheckpointId, "cp-1");

    // Success resets streak
    const okRes = breaker.recordToolResult("s1", "run_command", true, "ok");
    assert.equal(okRes, null);
    assert.equal(breaker.getState("s1").strikeCount, 0);

    // Explicit reset works
    breaker.recordToolResult("s1", "edit_file", false, "Target not found");
    assert.equal(breaker.getState("s1").strikeCount, 1);
    breaker.reset("s1");
    assert.equal(breaker.getState("s1").strikeCount, 0);
  });
});
