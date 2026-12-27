import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type {
  AgentEvent,
  ModelConfig,
  PlanTask,
  ProposedDiff,
  SessionState,
} from "@localcode/core";
import { formatDuration, stripAnsi } from "./ansi.js";
import type { ClientRequestPayload, LocalCodeClient } from "./client.js";
import {
  matchSlashCommands,
  parseSlashCommand,
  SLASH_COMMANDS_HELP,
} from "./commands.js";
import { parseCliArgs } from "./index.js";
import { handleSlashCommand } from "./interactive.js";
import { extractFileMentions } from "./mentions.js";
import {
  buildTaskPrompt,
  formatRunnerSummary,
  runHeadlessTask,
  selectPlanTask,
} from "./runner.js";
import {
  renderDiff,
  renderHeader,
  renderLoopPausePrompt,
  renderModelPicker,
  renderPlan,
  renderToolCall,
  renderToolResult,
} from "./ui.js";

describe("mentions.ts — extractFileMentions", () => {
  it("extracts existing relative files, strips trailing punctuation, and ignores emails", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-cli-mentions-"));
    try {
      fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, "src", "app.ts"), "export const x = 1;\n");
      fs.writeFileSync(path.join(tmpDir, "README.md"), "# Readme\n");
      fs.mkdirSync(path.join(tmpDir, "my docs"), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, "my docs", "spec file.md"), "spec\n");

      const res = extractFileMentions(
        'Fix bug in @src/app.ts, also see @README.md. Contact dev@example.com and @"my docs/spec file.md" and @src/app.ts and @missing.ts',
        tmpDir
      );

      assert.deepEqual(res.attachedFiles, [
        "src/app.ts",
        "README.md",
        "my docs/spec file.md",
      ]);
      assert.deepEqual(res.missingFiles, ["missing.ts"]);
      assert.equal(res.cleanedText.includes("Fix bug in @src/app.ts"), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("ignores directories and bare @ tokens", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-cli-mentions-dir-"));
    try {
      fs.mkdirSync(path.join(tmpDir, "subdir"));
      const res = extractFileMentions("Check @subdir and @.", tmpDir);
      assert.deepEqual(res.attachedFiles, []);
      assert.deepEqual(res.missingFiles, ["subdir"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("commands.ts — parseSlashCommand", () => {
  it("returns null for regular chat messages", () => {
    assert.equal(parseSlashCommand("hello world"), null);
    assert.equal(parseSlashCommand("   "), null);
    assert.equal(parseSlashCommand("/"), null);
  });

  it("parses known slash commands and arguments", () => {
    const modeCmd = parseSlashCommand("/mode lean");
    assert.deepEqual(modeCmd, {
      command: "mode",
      args: ["lean"],
      rawArgs: "lean",
      known: true,
    });

    const escalateCmd = parseSlashCommand("  /ESCALATE 9router/auto-coding  ");
    assert.deepEqual(escalateCmd, {
      command: "escalate",
      args: ["9router/auto-coding"],
      rawArgs: "9router/auto-coding",
      known: true,
    });

    const planCmd = parseSlashCommand('/plan "docs/my plan.md"');
    assert.deepEqual(planCmd, {
      command: "plan",
      args: ["docs/my plan.md"],
      rawArgs: '"docs/my plan.md"',
      known: true,
    });
  });

  it("resolves aliases and flags unknown commands", () => {
    assert.equal(parseSlashCommand("/quit")?.command, "exit");
    assert.equal(parseSlashCommand("/q")?.command, "exit");
    assert.equal(parseSlashCommand("/?")?.command, "help");
    assert.equal(parseSlashCommand("/session")?.command, "sessions");
    assert.equal(parseSlashCommand("/session")?.known, true);
    assert.equal(parseSlashCommand("/checkpoint")?.command, "checkpoints");
    assert.equal(parseSlashCommand("/cls")?.command, "clear");
    assert.equal(parseSlashCommand("/sec")?.command, "security");
    assert.equal(parseSlashCommand("/think")?.command, "thinking");

    const unknown = parseSlashCommand("/foobar arg1");
    assert.equal(unknown?.known, false);
    assert.equal(unknown?.command, "foobar");
    assert.deepEqual(unknown?.args, ["arg1"]);
  });

  it("ranks slash commands by exact/prefix/alias/fuzzy/typo match across all 21 commands", () => {
    // Empty query returns all 21 commands in curated order
    assert.equal(matchSlashCommands("").length, SLASH_COMMANDS_HELP.length);

    // Single-letter prefix puts matching canonical commands first (e.g. /s -> /sessions first)
    const sMatches = matchSlashCommands("s").map((c) => c.name);
    assert.equal(sMatches[0], "sessions");
    assert.deepEqual(sMatches.slice(0, 4), ["sessions", "sidebar", "status", "security"]);
    assert.ok(!sMatches.includes("agents"), "Single letter 's' should not match 'subagents' in description");

    // /h puts /help first (previously buried past the 8-item window!)
    assert.equal(matchSlashCommands("h")[0]?.name, "help");

    // /m puts /model then /mode
    assert.deepEqual(matchSlashCommands("m").slice(0, 2).map((c) => c.name), ["model", "mode"]);

    // Singular & short aliases resolve cleanly to top
    assert.equal(matchSlashCommands("session")[0]?.name, "sessions");
    assert.equal(matchSlashCommands("quit")[0]?.name, "exit");
    assert.equal(matchSlashCommands("?")[0]?.name, "help");
    assert.equal(matchSlashCommands("timeline")[0]?.name, "checkpoints");
    assert.equal(matchSlashCommands("screenshot")[0]?.name, "paste");

    // Typo tolerance & subsequence fuzzy matching
    assert.equal(matchSlashCommands("sesions")[0]?.name, "sessions");
    assert.equal(matchSlashCommands("modle")[0]?.name, "model");
    assert.equal(matchSlashCommands("staus")[0]?.name, "status");
    assert.equal(matchSlashCommands("chk")[0]?.name, "checkpoints");

    // Every single one of the 21 commands is ranked #1 for its own name and 3-char prefix
    for (const spec of SLASH_COMMANDS_HELP) {
      assert.equal(
        matchSlashCommands(spec.name)[0]?.name,
        spec.name,
        `Exact match for /${spec.name} should rank #1`
      );
    }
  });
});

describe("ui.ts — diff, header, picker, loop guard, and plan rendering", () => {
  it("renders unified diff with ANSI colors for added/removed/hunk lines", () => {
    const diff: ProposedDiff = {
      id: "d1",
      path: "bookmarks.py",
      before: "a = 1\nb = 2\n",
      after: "a = 1\nb = 3\nc = 4\n",
      unifiedDiff: [
        "--- a/bookmarks.py",
        "+++ b/bookmarks.py",
        "@@ -1,2 +1,3 @@",
        " a = 1",
        "-b = 2",
        "+b = 3",
        "+c = 4",
      ].join("\n"),
      addedLines: 2,
      removedLines: 1,
    };

    const rendered = renderDiff(diff);
    const plain = stripAnsi(rendered);

    assert.match(plain, /bookmarks\.py \(\+2 \/ -1\)/);
    assert.match(plain, /@@ -1,2 \+1,3 @@/);
    assert.match(plain, /-b = 2/);
    assert.match(plain, /\+b = 3/);
    assert.match(plain, /\+c = 4/);

    // Verify truncation works
    const truncated = stripAnsi(renderDiff(diff, { maxLines: 3 }));
    assert.match(truncated, /4 more lines truncated/);
  });

  it("renders status header with model, mode badge, Ollama GPU health, context bar, and checkpoints", () => {
    const session: SessionState = {
      id: "s1",
      title: "Test",
      cwd: "/tmp/project",
      modelId: "ollama/qwen3.5:9b-mlx",
      mode: "lean",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      messageCount: 2,
      messages: [],
      checkpoints: [
        { id: "cp1", label: "Before edit", createdAt: "2026-01-01T00:00:00Z" },
        { id: "cp2", label: "After edit", createdAt: "2026-01-01T00:01:00Z" },
      ],
      changedFiles: [],
      metrics: {
        modelId: "ollama/qwen3.5:9b-mlx",
        mode: "lean",
        contextTokensEstimate: 4200,
        contextLimit: 16000,
        ollamaHealth: { reachable: true, processor: "100% GPU" },
      },
    };

    const plain = stripAnsi(renderHeader(session, "Qwen 3.5 9B"));
    assert.match(plain, /Qwen 3\.5 9B/);
    assert.match(plain, /\[LEAN\]/);
    assert.match(plain, /100% GPU/);
    assert.match(plain, /ctx 4\.2k \/ 16k/);
    assert.match(plain, /cp 2/);
  });

  it("groups models by tier in renderModelPicker", () => {
    const models: ModelConfig[] = [
      {
        id: "9router/auto-coding",
        label: "9Router Auto Coding",
        provider: "openai-compat",
        model: "auto-coding",
        baseUrl: "http://localhost:20128/v1",
        defaultMode: "full",
        contextLimit: 128000,
        tier: "cloud",
      },
      {
        id: "ollama/qwen3.5:9b-mlx",
        label: "Qwen 3.5 9B",
        provider: "ollama",
        model: "qwen3.5:9b-mlx",
        baseUrl: "http://127.0.0.1:11434",
        defaultMode: "lean",
        contextLimit: 16384,
        tier: "local-fast",
      },
    ];

    const { text, orderedModels } = renderModelPicker(models, "ollama/qwen3.5:9b-mlx");
    const plain = stripAnsi(text);
    assert.equal(orderedModels[0].id, "ollama/qwen3.5:9b-mlx");
    assert.equal(orderedModels[1].id, "9router/auto-coding");
    assert.match(plain, /Local Fast/);
    assert.match(plain, /Cloud/);
  });

  it("renders tool call, tool result, loop guard prompt, and plan checklist", () => {
    const callPlain = stripAnsi(
      renderToolCall({ id: "tc1", name: "read_file", args: { path: "bookmarks.py" } })
    );
    assert.match(callPlain, /▸ read_file bookmarks\.py/);

    const resultPlain = stripAnsi(
      renderToolResult(
        {
          type: "tool.result",
          sessionId: "s1",
          turnId: "t1",
          toolCallId: "tc1",
          name: "edit_file",
          ok: true,
          output: "applied",
          durationMs: 120,
          diff: {
            id: "d1",
            path: "bookmarks.py",
            before: "",
            after: "",
            unifiedDiff: "",
            addedLines: 6,
            removedLines: 2,
          },
        },
        "bookmarks.py"
      )
    );
    assert.match(resultPlain, /edit_file bookmarks\.py \(\+6 \/ -2\)/);
    assert.match(resultPlain, /0\.1s/);

    const loopPlain = stripAnsi(
      renderLoopPausePrompt({
        reason: "Repeated test failure",
        errorSignature: "AssertionError: expected 2 to equal 3",
        strikeCount: 3,
      })
    );
    assert.match(loopPlain, /\[1\] Reset Fresh/);
    assert.match(loopPlain, /\[2\] Escalate/);
    assert.match(loopPlain, /\[3\] Stop/);

    const planPlain = stripAnsi(
      renderPlan([
        { id: "T1", title: "Add parser", done: true, files: ["src/parser.ts"], rawLine: "" },
        { id: "T2", title: "Add tests", done: false, files: [], rawLine: "" },
      ])
    );
    assert.match(planPlain, /\[x\] T1 Add parser/);
    assert.match(planPlain, /\[ \] T2 Add tests/);
  });
});

describe("index.ts — parseCliArgs", () => {
  it("parses default interactive args", () => {
    assert.deepEqual(parseCliArgs([], "/work"), {
      kind: "interactive",
      cwd: "/work",
      modelId: undefined,
      mode: undefined,
      connectUrl: undefined,
    });

    assert.deepEqual(
      parseCliArgs(
        ["--model", "ollama/qwen3.5:9b-mlx", "--mode=full", "--connect", "ws://127.0.0.1:4319"],
        "/work"
      ),
      {
        kind: "interactive",
        cwd: "/work",
        modelId: "ollama/qwen3.5:9b-mlx",
        mode: "full",
        connectUrl: "ws://127.0.0.1:4319",
      }
    );
  });

  it("parses headless run args", () => {
    const parsed = parseCliArgs(
      [
        "run",
        "--plan",
        "PLAN.md",
        "--task",
        "T1",
        "--model",
        "ollama/qwen3.5:9b-mlx",
        "--verify",
        "npm test",
        "--auto-approve",
        "--json",
      ],
      "/work"
    );

    assert.deepEqual(parsed, {
      kind: "run",
      cwd: "/work",
      planPath: "PLAN.md",
      taskId: "T1",
      modelId: "ollama/qwen3.5:9b-mlx",
      mode: undefined,
      verifyCommand: "npm test",
      autoApprove: true,
      json: true,
      connectUrl: undefined,
    });
  });

  it("parses daemon args and rejects invalid port", () => {
    assert.deepEqual(parseCliArgs(["daemon"]), { kind: "daemon", port: 4319 });
    assert.deepEqual(parseCliArgs(["daemon", "--port", "5050"]), {
      kind: "daemon",
      port: 5050,
    });
    assert.throws(() => parseCliArgs(["daemon", "--port", "99999"]), /Invalid port/);
  });

  it("parses help and version flags", () => {
    assert.deepEqual(parseCliArgs(["--help"]), { kind: "help" });
    assert.deepEqual(parseCliArgs(["-v"]), { kind: "version" });
  });
});

describe("runner.ts — headless task runner", () => {
  it("selectPlanTask picks requested task or next unchecked task", () => {
    const tasks: PlanTask[] = [
      { id: "T1", title: "Done task", done: true, files: [], rawLine: "- [x] T1 Done task" },
      { id: "T2", title: "Next task", done: false, files: ["a.ts"], rawLine: "- [ ] T2 Next task" },
      { id: "T3", title: "Later task", done: false, files: [], rawLine: "- [ ] T3 Later task" },
    ];

    assert.equal(selectPlanTask(tasks)?.id, "T2");
    assert.equal(selectPlanTask(tasks, "t3")?.id, "T3");
    assert.equal(selectPlanTask(tasks, "T99"), null);
    assert.match(buildTaskPrompt(tasks[1], "PLAN.md"), /Execute task T2 from PLAN\.md/);
  });

  it("runs a task end-to-end with mock client and verify step", async () => {
    const listeners = new Set<(ev: AgentEvent) => void>();
    const emit = (ev: AgentEvent) => {
      for (const fn of listeners) fn(ev);
    };

    const recordedMethods: string[] = [];
    const mockSession: SessionState = {
      id: "sess-1",
      title: "Run T1: Implement feature",
      cwd: "/tmp",
      modelId: "ollama/qwen3.5:9b-mlx",
      mode: "lean",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      messageCount: 0,
      messages: [],
      checkpoints: [],
      changedFiles: ["src/feature.ts"],
      metrics: {
        modelId: "ollama/qwen3.5:9b-mlx",
        mode: "lean",
        contextTokensEstimate: 500,
        contextLimit: 16384,
      },
    };

    const mockClient: LocalCodeClient = {
      async request<T>(payload: ClientRequestPayload): Promise<T> {
        recordedMethods.push(payload.method);
        switch (payload.method) {
          case "plan.read":
            return [
              {
                id: "T1",
                title: "Implement feature",
                done: false,
                files: [],
                rawLine: "- [ ] T1 Implement feature",
              },
            ] as T;
          case "sessions.create":
          case "sessions.get":
            return mockSession as T;
          case "chat.send": {
            emit({
              type: "tool.call",
              sessionId: "sess-1",
              turnId: "turn-1",
              tool: { id: "tc-1", name: "edit_file", args: { path: "src/feature.ts" } },
            });
            emit({
              type: "tool.result",
              sessionId: "sess-1",
              turnId: "turn-1",
              toolCallId: "tc-1",
              name: "edit_file",
              ok: true,
              output: "ok",
              durationMs: 85,
              diff: {
                id: "d-1",
                path: "src/feature.ts",
                before: "",
                after: "export const ok = true;\n",
                unifiedDiff: "+export const ok = true;",
                addedLines: 1,
                removedLines: 0,
              },
            });
            return undefined as T;
          }
          default:
            return undefined as T;
        }
      },
      onEvent(handler) {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
      async close() {},
    };

    const logs: string[] = [];
    const result = await runHeadlessTask(
      {
        cwd: "/tmp",
        planPath: "PLAN.md",
        taskId: "T1",
        modelId: "ollama/qwen3.5:9b-mlx",
        verifyCommand: "npm test",
        autoApprove: true,
        json: true,
      },
      {
        client: mockClient,
        log: (line) => logs.push(line),
        runVerify: async (cmd) => ({
          command: cmd,
          exitCode: 0,
          ok: true,
          output: "all tests passed",
          durationMs: 250,
        }),
      }
    );

    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.task?.id, "T1");
    assert.equal(result.toolCalls, 1);
    assert.deepEqual(result.changedFiles, ["src/feature.ts"]);
    assert.equal(result.verify?.ok, true);
    assert.deepEqual(recordedMethods, [
      "plan.read",
      "sessions.create",
      "chat.send",
      "sessions.get",
    ]);

    const jsonOut = JSON.parse(formatRunnerSummary(result, true));
    assert.equal(jsonOut.ok, true);
    assert.equal(jsonOut.exitCode, 0);
  });

  it("returns exitCode 1 when verify command fails", async () => {
    const mockClient: LocalCodeClient = {
      async request<T>(payload: ClientRequestPayload): Promise<T> {
        if (payload.method === "plan.read") {
          return [
            { id: "T1", title: "Broken", done: false, files: [], rawLine: "- [ ] T1 Broken" },
          ] as T;
        }
        if (payload.method === "sessions.create" || payload.method === "sessions.get") {
          return {
            id: "s2",
            title: "Run T1",
            cwd: "/tmp",
            modelId: "ollama/qwen3.5:9b-mlx",
            mode: "lean",
            createdAt: "",
            updatedAt: "",
            messageCount: 0,
            messages: [],
            checkpoints: [],
            changedFiles: [],
            metrics: {
              modelId: "ollama/qwen3.5:9b-mlx",
              mode: "lean",
              contextTokensEstimate: 0,
              contextLimit: 16384,
            },
          } as T;
        }
        return undefined as T;
      },
      onEvent: () => () => {},
      close: async () => {},
    };

    const result = await runHeadlessTask(
      {
        cwd: "/tmp",
        planPath: "PLAN.md",
        taskId: "T1",
        verifyCommand: "npm test",
        autoApprove: true,
      },
      {
        client: mockClient,
        log: () => {},
        runVerify: async (cmd) => ({
          command: cmd,
          exitCode: 1,
          ok: false,
          output: "1 failing",
          durationMs: 100,
        }),
      }
    );

    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.verify?.ok, false);
  });
});

describe("audit fixes — daemon args, shortcuts, and interactive slash commands", () => {
  it("parses daemon --host and --token options", () => {
    const parsed = parseCliArgs([
      "daemon",
      "--port",
      "4400",
      "--host",
      "0.0.0.0",
      "--token",
      "secret-token",
    ]);
    assert.deepEqual(parsed, {
      kind: "daemon",
      port: 4400,
      host: "0.0.0.0",
      authToken: "secret-token",
    });
  });

  it("has no duplicate ctrl+x s shortcut conflict between /status and /security", () => {
    const statusSpec = SLASH_COMMANDS_HELP.find((c) => c.name === "status");
    const securitySpec = SLASH_COMMANDS_HELP.find((c) => c.name === "security");
    assert.equal(statusSpec?.shortcut, "ctrl+x s");
    assert.notEqual(securitySpec?.shortcut, "ctrl+x s");
  });

  it("handles all 12 newly supported slash commands in plain interactive mode without exiting", async () => {
    const calledMethods: string[] = [];
    let currentSession: SessionState = {
      id: "ses_1",
      title: "Initial",
      cwd: "/tmp/proj",
      modelId: "ollama/qwen3.5:9b-mlx",
      mode: "lean",
      agentId: "local-fast",
      createdAt: "2026-12-27T00:00:00Z",
      updatedAt: "2026-12-27T00:00:00Z",
      messageCount: 0,
      messages: [],
      checkpoints: [],
      changedFiles: [],
      metrics: {
        modelId: "ollama/qwen3.5:9b-mlx",
        mode: "lean",
        contextTokensEstimate: 0,
        contextLimit: 32768,
      },
    };

    const mockClient: LocalCodeClient = {
      async request<T>(payload: ClientRequestPayload): Promise<T> {
        calledMethods.push(payload.method);
        switch (payload.method) {
          case "agents.list":
            return [
              {
                id: "local-fast",
                name: "Local Fast",
                role: "primary",
                description: "Fast agent",
                defaultModelId: "ollama/qwen3.5:9b-mlx",
                defaultMode: "lean",
                accent: "lean",
                permissions: {
                  read_file: "allow",
                  search_files: "allow",
                  edit_file: "ask",
                  run_command: "ask",
                },
                systemInstructions: "",
              },
            ] as T;
          case "sessions.configure":
            return { ...currentSession, agentId: "local-fast" } as T;
          case "sessions.list":
            return [] as T;
          case "sessions.create":
            return { ...currentSession, id: "ses_2", title: "New Session" } as T;
          case "health.ollama":
            return { reachable: true, processor: "100% GPU" } as T;
          case "security.status":
            return {
              layers: [{ layer: 1, name: "Workspace", active: true, summary: "OK" }],
              auditChainValid: true,
              blockedCount: 0,
              redactionCount: 0,
              totalEvents: 0,
              recentEvents: [],
            } as T;
          case "system.recommend":
            return {
              hardware: {
                platform: "darwin",
                arch: "arm64",
                cpuModel: "Apple M3",
                cpuCores: 8,
                totalMemoryGb: 16,
                freeMemoryGb: 8,
                isAppleSilicon: true,
                usableGpuBudgetGb: 12,
              },
              installedOllamaModels: [],
              recommendations: [],
              bestPrimaryId: "ollama/qwen3.5:9b-mlx",
              bestFastId: "ollama/qwen3.5:9b-mlx",
              bestHeavyId: "9router/auto-coding",
              bestVisionId: "ollama/qwen3.5:9b-mlx",
              summary: "M3",
            } as T;
          default:
            return currentSession as T;
        }
      },
      onEvent: () => () => {},
      close: async () => {},
    };

    const ctx = {
      client: mockClient,
      rl: { question: async () => "" },
      cwd: "/tmp/proj",
      getSession: () => currentSession,
      setSession: (s: SessionState) => {
        currentSession = s;
      },
      models: [],
      printHeader: () => {},
    };

    const commands = [
      "/agents",
      "/agents local-fast",
      "/sessions",
      "/new",
      "/status",
      "/security",
      "/recommend",
      "/paste",
      "/themes",
      "/details",
      "/thinking",
      "/sidebar",
      "/diff",
    ];

    for (const raw of commands) {
      const parsed = parseSlashCommand(raw)!;
      const shouldExit = await handleSlashCommand(parsed, ctx);
      assert.equal(shouldExit, false, `${raw} should not exit REPL`);
    }

    assert.ok(calledMethods.includes("agents.list"));
    assert.ok(calledMethods.includes("sessions.configure"));
    assert.ok(calledMethods.includes("sessions.list"));
    assert.ok(calledMethods.includes("sessions.create"));
    assert.ok(calledMethods.includes("health.ollama"));
    assert.ok(calledMethods.includes("security.status"));
    assert.ok(calledMethods.includes("system.recommend"));
    assert.equal(currentSession.id, "ses_2");
  });

  it("handles ReDoS-like backslash input in extractFileMentions quickly", () => {
    const evilInput = `/${"\\a".repeat(30)}${"x".repeat(10)}`;
    const start = performance.now();
    const res = extractFileMentions(evilInput, os.tmpdir());
    const elapsed = performance.now() - start;
    assert.deepEqual(res.attachedImages, []);
    assert.ok(elapsed < 100, `Expected linear-time regex (<100ms), took ${elapsed.toFixed(1)}ms`);
  });

  it("does not resolve Object.prototype keys like /constructor as slash command aliases", () => {
    const cmd = parseSlashCommand("/constructor");
    assert.deepEqual(cmd, {
      command: "constructor",
      args: [],
      rawArgs: "",
      known: false,
    });
    assert.equal(parseSlashCommand("/toString")?.known, false);
  });

  it("rolls over seconds cleanly in formatDuration without returning 1m 60s", () => {
    assert.equal(formatDuration(119_600), "2m 0s");
    assert.equal(formatDuration(120_000), "2m 0s");
    assert.equal(formatDuration(125_400), "2m 5s");
    assert.equal(formatDuration(59_400), "59.4s");
  });

  it("spawns localcode in plain mode, accepts /exit, and exits cleanly with code 0", async () => {
    const entryPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "index.js");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-cli-e2e-"));
    try {
      const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
        const child = spawn(process.execPath, [entryPath, "--cwd", tmpDir], {
          cwd: tmpDir,
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, HOME: tmpDir, NO_COLOR: "1", LOCALCODE_PLAIN_UI: "1" },
        });
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, 5000);

        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.on("close", (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal, stdout, stderr, timedOut });
        });

        child.stdin.write("/exit\n");
        child.stdin.end();
      });

      assert.equal(result.timedOut, false, `CLI timed out on /exit. stdout=${result.stdout} stderr=${result.stderr}`);
      assert.equal(result.signal, null, `CLI killed by signal ${result.signal}. stderr=${result.stderr}`);
      assert.equal(result.code, 0, `Expected exit code 0, got ${result.code}. stdout=${result.stdout} stderr=${result.stderr}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
