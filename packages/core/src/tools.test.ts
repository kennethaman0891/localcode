import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { CORE_TOOL_DEFINITIONS, executeTool, listWorkspaceFiles } from "./tools.js";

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

    // listWorkspaceFiles skips sensitive files
    fs.writeFileSync(path.join(cwd, ".env"), "SECRET=123\n");
    fs.writeFileSync(path.join(cwd, "private.pem"), "PEM\n");
    assert.deepEqual(listWorkspaceFiles(cwd), ["src/math.ts"]);

    // read_file past EOF returns informative message instead of inverted range
    const pastEof = await executeTool(
      { id: "t7", name: "read_file", args: { path: "src/math.ts", startLine: 50 } },
      { cwd, mode: "lean", autoApprove: true }
    );
    assert.equal(pastEof.ok, true);
    assert.match(pastEof.output, /past EOF/i);

    // edit_file no-op skips checkpoint and rewrite
    let noopCheckpointed = false;
    const noopRes = await executeTool(
      {
        id: "t8",
        name: "edit_file",
        args: { path: "src/math.ts", target: "return a + b;", replacement: "return a + b;" },
      },
      {
        cwd,
        mode: "lean",
        autoApprove: true,
        onBeforeWrite: () => {
          noopCheckpointed = true;
        },
      }
    );
    assert.equal(noopRes.ok, true);
    assert.equal(noopCheckpointed, false);
    assert.match(noopRes.output, /No changes made/i);

    // edit_file fails closed when approval is required and no requestApproval handler is configured
    const failClosedEdit = await executeTool(
      {
        id: "t9",
        name: "edit_file",
        args: { path: "src/math.ts", target: "return a + b;", replacement: "return a * b;" },
      },
      { cwd, mode: "lean", autoApprove: false }
    );
    assert.equal(failClosedEdit.ok, false);
    assert.match(failClosedEdit.output, /no approval handler/i);

    // run_command fails closed when approval is required and no requestApproval handler is configured
    const failClosedCmd = await executeTool(
      { id: "t10", name: "run_command", args: { command: "echo hi" } },
      { cwd, mode: "lean", autoApprove: false }
    );
    assert.equal(failClosedCmd.ok, false);
    assert.match(failClosedCmd.output, /no approval handler/i);

    // read_file and search_files enforce agent deny permissions
    const denyReadAgent = {
      id: "restricted",
      name: "Restricted",
      role: "subagent" as const,
      description: "Test",
      defaultModelId: "ollama/qwen3.5:9b-mlx",
      defaultMode: "lean" as const,
      accent: "info" as const,
      permissions: {
        read_file: "deny" as const,
        search_files: "deny" as const,
        edit_file: "deny" as const,
        run_command: "deny" as const,
      },
      systemInstructions: "Test",
    };
    const deniedRead = await executeTool(
      { id: "t11", name: "read_file", args: { path: "src/math.ts" } },
      { cwd, mode: "lean", agent: denyReadAgent, autoApprove: true }
    );
    assert.equal(deniedRead.ok, false);
    assert.match(deniedRead.output, /denied by agent/i);

    const deniedSearch = await executeTool(
      { id: "t12", name: "search_files", args: { query: "add" } },
      { cwd, mode: "lean", agent: denyReadAgent, autoApprove: true }
    );
    assert.equal(deniedSearch.ok, false);
    assert.match(deniedSearch.output, /denied by agent/i);

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("handles pre-aborted commands, zero-dir globstar, finite read lines, pre-approval path checks, CRLF edits, and maxResults schema", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-tools-audit-"));
    try {
      fs.writeFileSync(path.join(cwd, "root.ts"), "export const token = 42;\r\nexport const next = 1;\r\n", "utf8");
      fs.mkdirSync(path.join(cwd, "nested"), { recursive: true });
      fs.writeFileSync(path.join(cwd, "nested/sub.ts"), "export const token = 99;\n", "utf8");

      // [08] Pre-aborted signal returns aborted without spawning
      const ac = new AbortController();
      ac.abort();
      const marker = path.join(cwd, "should-not-exist.txt");
      const abortedRes = await executeTool(
        { id: "a1", name: "run_command", args: { command: `touch "${marker}"` } },
        { cwd, mode: "lean", autoApprove: true, signal: ac.signal }
      );
      assert.equal(abortedRes.ok, false);
      assert.match(abortedRes.output, /aborted/i);
      assert.equal(fs.existsSync(marker), false);

      // [09] **/*.ts matches root.ts (zero directory levels) as well as nested/sub.ts
      const globRes = await executeTool(
        { id: "a2", name: "search_files", args: { query: "token", glob: "**/*.ts" } },
        { cwd, mode: "lean", autoApprove: true }
      );
      assert.equal(globRes.ok, true);
      assert.match(globRes.output, /root\.ts:1:/);
      assert.match(globRes.output, /nested\/sub\.ts:1:/);

      // [10] Non-finite startLine / endLine fall back cleanly
      const readRes = await executeTool(
        { id: "a3", name: "read_file", args: { path: "root.ts", startLine: Number.NaN, endLine: Number.POSITIVE_INFINITY } },
        { cwd, mode: "lean", autoApprove: true }
      );
      assert.equal(readRes.ok, true);
      assert.match(readRes.output, /1: export const token = 42;/);
      assert.match(readRes.output, /2: export const next = 1;/);

      // [11] read_file validates path existence/containment before prompting for approval
      let approvalCalled = false;
      const askReadAgent = {
        id: "ask-read",
        name: "AskRead",
        role: "subagent" as const,
        description: "Test",
        defaultModelId: "ollama/qwen3.5:9b-mlx",
        defaultMode: "lean" as const,
        accent: "info" as const,
        permissions: {
          read_file: "ask" as const,
          search_files: "allow" as const,
          edit_file: "deny" as const,
          run_command: "deny" as const,
        },
        systemInstructions: "Test",
      };
      const missingRes = await executeTool(
        { id: "a4", name: "read_file", args: { path: "does-not-exist.ts" } },
        {
          cwd,
          mode: "lean",
          agent: askReadAgent,
          autoApprove: false,
          requestApproval: async () => {
            approvalCalled = true;
            return true;
          },
        }
      );
      assert.equal(missingRes.ok, false);
      assert.match(missingRes.output, /File not found/i);
      assert.equal(approvalCalled, false);

      // [12] edit_file CRLF fallback matching and replacement conversion
      const crlfRes = await executeTool(
        {
          id: "a5",
          name: "edit_file",
          args: {
            path: "root.ts",
            target: "export const token = 42;\nexport const next = 1;",
            replacement: "export const token = 7;\nexport const next = 2;",
          },
        },
        { cwd, mode: "lean", autoApprove: true }
      );
      assert.equal(crlfRes.ok, true);
      assert.equal(
        fs.readFileSync(path.join(cwd, "root.ts"), "utf8"),
        "export const token = 7;\r\nexport const next = 2;\r\n"
      );

      // [13] search_files.maxResults schema description
      const searchTool = CORE_TOOL_DEFINITIONS.find((t) => t.function.name === "search_files");
      const maxResultsProp = (
        searchTool?.function.parameters.properties as Record<string, { description?: string }>
      ).maxResults;
      assert.equal(
        maxResultsProp?.description,
        "Maximum number of matches to return (default 30 in lean mode, 60 in full mode, max 200)."
      );
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
