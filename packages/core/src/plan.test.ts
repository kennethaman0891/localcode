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
      "- [ ] T3: Unbolded colon task",
      "- [ ] T4:: Unbolded double-colon task",
    ].join("\n");

    const tasks = parsePlanMarkdown(md);
    assert.equal(tasks.length, 4);
    assert.equal(tasks[2].id, "T3");
    assert.equal(tasks[2].title, "Unbolded colon task");
    assert.equal(tasks[3].id, "T4");
    assert.equal(tasks[3].title, "Unbolded double-colon task");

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

  it("handles non-indented metadata bullets and terminates task block on non-metadata bullets or headings", () => {
    const md = [
      "# Roadmap",
      "- [ ] **T1 — First**",
      "- Files: `src/a.ts`",
      "- Verify: `npm run test:a`",
      "- Regular note ends T1 block",
      "  - Files: `src/should-not-leak.ts`",
      "  - Verify: `should-not-leak`",
      "- [ ] **T2 — Second**",
      "## Next Section",
      "  - Files: `src/after-heading.ts`",
    ].join("\n");

    const tasks = parsePlanMarkdown(md);
    assert.equal(tasks.length, 2);
    assert.deepEqual(tasks[0].files, ["src/a.ts"]);
    assert.equal(tasks[0].verifyCommand, "npm run test:a");
    assert.deepEqual(tasks[1].files, []);
    assert.equal(tasks[1].verifyCommand, undefined);
  });
});
