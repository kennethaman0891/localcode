import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { markPlanTaskDone, parsePlanMarkdown } from "./plan.js";

describe("plan markdown parser", () => {
  it("parses tasks, files, and verify commands", () => {
    const md = [
      "# Roadmap",
      "- [ ] **T1 — Build diff engine**",
      "  - Files: `src/diff.ts`, `src/diff.test.ts`",
      "  - Verify: `npm test`",
      "- [x] **T2 — Protocol contract**",
      "  Files: src/protocol.ts",
      "  Verify: tsc --noEmit",
    ].join("\n");

    const tasks = parsePlanMarkdown(md);
    assert.equal(tasks.length, 2);

    assert.equal(tasks[0].id, "T1");
    assert.equal(tasks[0].title, "Build diff engine");
    assert.equal(tasks[0].done, false);
    assert.deepEqual(tasks[0].files, ["src/diff.ts", "src/diff.test.ts"]);
    assert.equal(tasks[0].verifyCommand, "npm test");

    assert.equal(tasks[1].id, "T2");
    assert.equal(tasks[1].title, "Protocol contract");
    assert.equal(tasks[1].done, true);
    assert.deepEqual(tasks[1].files, ["src/protocol.ts"]);
    assert.equal(tasks[1].verifyCommand, "tsc --noEmit");
  });

  it("marks a pending task as done on disk", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-plan-"));
    const planPath = path.join(dir, "PLAN.md");
    fs.writeFileSync(
      planPath,
      "- [ ] **T1 — First task**\n  - Files: a.ts\n- [ ] **T2 — Second task**\n",
      "utf8"
    );

    const updated = markPlanTaskDone(planPath, "T1");
    assert.equal(updated, true);

    const updatedAgain = markPlanTaskDone(planPath, "T1");
    assert.equal(updatedAgain, false);

    const tasks = parsePlanMarkdown(fs.readFileSync(planPath, "utf8"));
    assert.equal(tasks[0].done, true);
    assert.equal(tasks[1].done, false);

    fs.rmSync(dir, { recursive: true, force: true });
  });
});
