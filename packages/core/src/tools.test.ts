import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { executeTool, listWorkspaceFiles } from "./tools.js";

describe("core tools", () => {
  it("supports read_file, edit_file with approval & diff, search_files ignoring node_modules/dist, and run_command", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-tools-"));
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.mkdirSync(path.join(cwd, "node_modules/pkg"), { recursive: true });
    fs.mkdirSync(path.join(cwd, "dist"), { recursive: true });

    fs.writeFileSync(path.join(cwd, "src/math.ts"), "export function add(a: number, b: number) {\n  return a - b;\n}\n");
    fs.writeFileSync(path.join(cwd, "node_modules/pkg/index.js"), "const secret = 'add';\n");
    fs.writeFileSync(path.join(cwd, "dist/math.js"), "export function add() {}\n");

    // search_files ignores node_modules & dist
    const searchRes = await executeTool(
      { id: "t1", name: "search_files", args: { query: "add" } },
      { cwd, mode: "lean", autoApprove: true }
    );
    assert.equal(searchRes.ok, true);
    assert.match(searchRes.output, /src\/math\.ts:1:/);
    assert.doesNotMatch(searchRes.output, /node_modules/);
    assert.doesNotMatch(searchRes.output, /dist\//);

    // listWorkspaceFiles ignores node_modules & dist
    const files = listWorkspaceFiles(cwd);
    assert.deepEqual(files, ["src/math.ts"]);

    // read_file with line range
    const readRes = await executeTool(
      { id: "t2", name: "read_file", args: { path: "src/math.ts", startLine: 2, endLine: 2 } },
      { cwd, mode: "lean", autoApprove: true }
    );
    assert.equal(readRes.ok, true);
    assert.match(readRes.output, /2:   return a - b;/);

    // edit_file rejected when approval returns false
    const rejectedRes = await executeTool(
      {
        id: "t3",
        name: "edit_file",
        args: { path: "src/math.ts", target: "return a - b;", replacement: "return a + b;" },
      },
      {
        cwd,
        mode: "lean",
        autoApprove: false,
        requestApproval: async (_tool, diff) => {
          assert.ok(diff);
          assert.equal(diff.addedLines, 1);
          assert.equal(diff.removedLines, 1);
          return false;
        },
      }
    );
    assert.equal(rejectedRes.ok, false);
    assert.match(fs.readFileSync(path.join(cwd, "src/math.ts"), "utf8"), /return a - b;/);

    // edit_file approved writes file and triggers onBeforeWrite
    let checkpointedPath = "";
    const approvedRes = await executeTool(
      {
        id: "t4",
        name: "edit_file",
        args: { path: "src/math.ts", target: "return a - b;", replacement: "return a + b;" },
      },
      {
        cwd,
        mode: "lean",
        autoApprove: false,
        requestApproval: async () => true,
        onBeforeWrite: (rel) => {
          checkpointedPath = rel;
        },
      }
    );
    assert.equal(approvedRes.ok, true);
    assert.equal(checkpointedPath, "src/math.ts");
    assert.match(fs.readFileSync(path.join(cwd, "src/math.ts"), "utf8"), /return a \+ b;/);

    // run_command success and head/tail truncation in lean mode
    const cmdRes = await executeTool(
      {
        id: "t5",
        name: "run_command",
        args: { command: "node -e \"console.log('X'.repeat(6000))\"" },
      },
      { cwd, mode: "lean", autoApprove: true }
    );
    assert.equal(cmdRes.ok, true);
    assert.match(cmdRes.output, /truncated/);

    // path traversal blocked
    const escapeRes = await executeTool(
      { id: "t6", name: "read_file", args: { path: "../../etc/passwd" } },
      { cwd, mode: "lean", autoApprove: true }
    );
    assert.equal(escapeRes.ok, false);
    assert.match(escapeRes.output, /escapes workspace root/i);

    fs.rmSync(cwd, { recursive: true, force: true });
  });
});
