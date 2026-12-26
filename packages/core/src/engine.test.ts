import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { WebSocket } from "ws";
import { startDaemonServer } from "./daemon.js";
import { LocalCodeEngine } from "./engine.js";
import type { AgentEvent, ServerResponse, SessionState } from "./protocol.js";
import type { ProviderChatRequest, ProviderChatResponse } from "./providers.js";

describe("LocalCodeEngine", () => {
  it("streams tokens, handles tool approval + diff, creates checkpoint, and undoes cleanly", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-eng-cwd-"));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-eng-data-"));
    const targetFile = path.join(cwd, "greet.ts");
    fs.writeFileSync(targetFile, 'export const msg = "old";\n', "utf8");
    fs.writeFileSync(path.join(cwd, "PLAN.md"), "- [ ] **T1 — Update greeting**\n  - Files: greet.ts\n", "utf8");

    let callIndex = 0;
    const mockProvider = async (req: ProviderChatRequest): Promise<ProviderChatResponse> => {
      callIndex++;
      if (callIndex === 1) {
        // Verify attached file content was expanded into user message
        const userMsg = req.messages.find((m) => m.role === "user");
        assert.ok(userMsg?.content.includes('export const msg = "old";'));

        req.onToken?.("Updating ");
        req.onToken?.("greet.ts");
        return {
          content: "Updating greet.ts",
          toolCalls: [
            {
              id: "tc-1",
              name: "edit_file",
              args: {
                path: "greet.ts",
                target: 'export const msg = "old";',
                replacement: 'export const msg = "new";',
              },
            },
          ],
          tokensPerSec: 48.5,
        };
      }
      req.onToken?.("Done!");
      return {
        content: "Done!",
        toolCalls: [],
        tokensPerSec: 52.0,
      };
    };

    const engine = new LocalCodeEngine({
      dataDir,
      provider: mockProvider,
      healthChecker: async () => ({
        reachable: true,
        loadedModel: "qwen3.5:9b-mlx",
        processor: "100% GPU",
      }),
    });

    const events: AgentEvent[] = [];
    engine.onEvent((ev) => {
      events.push(ev);
      if (ev.type === "tool.approval_required") {
        assert.equal(ev.tool.name, "edit_file");
        assert.ok(ev.diff);
        assert.equal(ev.diff.addedLines, 1);
        assert.equal(ev.diff.removedLines, 1);
        void engine.handleRequest({
          id: "approve-1",
          method: "tool.approve",
          params: { sessionId: ev.sessionId, approvalId: ev.approvalId, approved: true },
        });
      }
    });

    const modelsResp = await engine.handleRequest({ id: "m1", method: "models.list" });
    assert.equal(modelsResp.ok, true);
    assert.ok(Array.isArray(modelsResp.result));

    const healthResp = await engine.handleRequest({ id: "h1", method: "health.ollama" });
    assert.equal(healthResp.ok, true);
    assert.equal((healthResp.result as { reachable: boolean }).reachable, true);

    const planResp = await engine.handleRequest({ id: "p1", method: "plan.read", params: { cwd } });
    assert.equal(planResp.ok, true);
    assert.equal((planResp.result as { tasks: unknown[] }).tasks.length, 1);

    const createResp = await engine.handleRequest({
      id: "c1",
      method: "sessions.create",
      params: { cwd },
    });
    assert.equal(createResp.ok, true);
    const session = createResp.result as SessionState;

    const sendResp = await engine.handleRequest({
      id: "s1",
      method: "chat.send",
      params: {
        sessionId: session.id,
        text: "Change greeting to new",
        attachedFiles: ["greet.ts"],
        autoApprove: false,
      },
    });
    assert.equal(sendResp.ok, true);
    assert.equal(fs.readFileSync(targetFile, "utf8"), 'export const msg = "new";\n');

    // Verify key events were emitted
    assert.ok(events.some((e) => e.type === "turn.start"));
    assert.ok(events.some((e) => e.type === "token.delta" && e.delta === "Updating "));
    assert.ok(events.some((e) => e.type === "tool.approval_required"));
    assert.ok(events.some((e) => e.type === "checkpoint.created"));
    assert.ok(events.some((e) => e.type === "tool.result" && e.ok));
    assert.ok(events.some((e) => e.type === "turn.end"));

    // Undo checkpoint restores original file content
    const undoResp = await engine.handleRequest({
      id: "u1",
      method: "checkpoint.undo",
      params: { sessionId: session.id },
    });
    assert.equal(undoResp.ok, true);
    assert.equal(fs.readFileSync(targetFile, "utf8"), 'export const msg = "old";\n');

    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("triggers loop.paused on 2 consecutive identical tool failures and escalates to 9router/auto-coding", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-loop-cwd-"));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-loop-data-"));

    const observedModels: string[] = [];
    let turnCount = 0;

    const mockProvider = async (req: ProviderChatRequest): Promise<ProviderChatResponse> => {
      turnCount++;
      observedModels.push(req.model.id);

      if (turnCount <= 2) {
        return {
          content: `Attempt ${turnCount}`,
          toolCalls: [
            {
              id: `tc-${turnCount}`,
              name: "read_file",
              args: { path: "missing-file.ts" },
            },
          ],
        };
      }

      // 3rd turn runs after escalation to 9router/auto-coding
      return {
        content: "Resolved on cloud model",
        toolCalls: [],
      };
    };

    const engine = new LocalCodeEngine({ dataDir, provider: mockProvider });
    let pausedCount = 0;

    engine.onEvent((ev) => {
      if (ev.type === "loop.paused") {
        pausedCount++;
        assert.equal(ev.payload.strikeCount, 2);
        assert.equal(ev.payload.suggestedEscalationModelId, "9router/auto-coding");
        void engine.handleRequest({
          id: "resolve-1",
          method: "loop.resolve",
          params: {
            sessionId: ev.sessionId,
            action: "escalate",
            escalateModelId: "9router/auto-coding",
          },
        });
      }
    });

    const created = await engine.handleRequest({
      id: "c1",
      method: "sessions.create",
      params: { cwd, modelId: "ollama/qwen3.5:9b-mlx" },
    });
    const session = created.result as SessionState;

    const sendResp = await engine.handleRequest({
      id: "s1",
      method: "chat.send",
      params: { sessionId: session.id, text: "Read missing file", autoApprove: true },
    });

    assert.equal(sendResp.ok, true);
    assert.equal(pausedCount, 1);
    assert.deepEqual(observedModels, [
      "ollama/qwen3.5:9b-mlx",
      "ollama/qwen3.5:9b-mlx",
      "9router/auto-coding",
    ]);

    const finalSession = sendResp.result as SessionState;
    assert.equal(finalSession.modelId, "9router/auto-coding");
    assert.equal(finalSession.mode, "full");

    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("serves HTTP /health and JSON-RPC over WebSocket via startDaemonServer", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-daemon-data-"));
    const engine = new LocalCodeEngine({ dataDir });
    const daemon = await startDaemonServer({ port: 0, host: "127.0.0.1", engine });

    try {
      const healthRes = await fetch(`http://${daemon.host}:${daemon.port}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as { ok: boolean };
      assert.equal(healthJson.ok, true);

      const wsResp = await new Promise<ServerResponse>((resolve, reject) => {
        const ws = new WebSocket(`ws://${daemon.host}:${daemon.port}`);
        ws.on("open", () => {
          ws.send(JSON.stringify({ id: "ws-1", method: "models.list" }));
        });
        ws.on("message", (data) => {
          const parsed = JSON.parse(data.toString("utf8")) as ServerResponse;
          if (parsed.id === "ws-1") {
            ws.close();
            resolve(parsed);
          }
        });
        ws.on("error", reject);
      });

      assert.equal(wsResp.ok, true);
      assert.ok(Array.isArray(wsResp.result));
    } finally {
      await daemon.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("updates a session's cwd via sessions.configure, persists it, emits session.state, and isolates other sessions", async () => {
    const cwdA = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-cwd-a-"));
    const cwdB = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-cwd-b-"));
    const cwdNext = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-cwd-next-"));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-cwd-data-"));

    try {
      const engine = new LocalCodeEngine({ dataDir });
      const events: AgentEvent[] = [];
      engine.onEvent((ev) => events.push(ev));

      const createA = await engine.handleRequest({
        id: "ca",
        method: "sessions.create",
        params: { cwd: cwdA, title: "Session A" },
      });
      const createB = await engine.handleRequest({
        id: "cb",
        method: "sessions.create",
        params: { cwd: cwdB, title: "Session B" },
      });
      assert.equal(createA.ok, true);
      assert.equal(createB.ok, true);

      const sessionA = createA.result as SessionState;
      const sessionB = createB.result as SessionState;
      events.length = 0;

      const configResp = await engine.handleRequest({
        id: "cfg-1",
        method: "sessions.configure",
        params: { sessionId: sessionA.id, cwd: `  ${cwdNext}  ` },
      });
      assert.equal(configResp.ok, true);
      const updatedA = configResp.result as SessionState;
      const resolvedNext = path.resolve(cwdNext);
      assert.equal(updatedA.cwd, resolvedNext);

      // Verify session.state was emitted with the new cwd
      const stateEvent = events.find(
        (e): e is Extract<AgentEvent, { type: "session.state" }> =>
          e.type === "session.state" && e.session.id === sessionA.id
      );
      assert.ok(stateEvent);
      assert.equal(stateEvent.session.cwd, resolvedNext);

      // Verify persistence to SessionStore via a fresh engine instance
      const reloadedEngine = new LocalCodeEngine({ dataDir });
      const fetchedA = await reloadedEngine.handleRequest({
        id: "get-a",
        method: "sessions.get",
        params: { sessionId: sessionA.id },
      });
      const fetchedB = await reloadedEngine.handleRequest({
        id: "get-b",
        method: "sessions.get",
        params: { sessionId: sessionB.id },
      });
      assert.equal(fetchedA.ok, true);
      assert.equal(fetchedB.ok, true);
      assert.equal((fetchedA.result as SessionState).cwd, resolvedNext);
      assert.equal((fetchedB.result as SessionState).cwd, path.resolve(cwdB));
    } finally {
      fs.rmSync(cwdA, { recursive: true, force: true });
      fs.rmSync(cwdB, { recursive: true, force: true });
      fs.rmSync(cwdNext, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("rejects non-existent paths and file paths in sessions.configure cwd", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-cwd-err-"));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-cwd-err-data-"));
    const filePath = path.join(cwd, "not-a-dir.txt");
    fs.writeFileSync(filePath, "hello\n", "utf8");
    const missingPath = path.join(cwd, "does-not-exist");

    try {
      const engine = new LocalCodeEngine({ dataDir });
      const created = await engine.handleRequest({
        id: "c-err",
        method: "sessions.create",
        params: { cwd },
      });
      assert.equal(created.ok, true);
      const session = created.result as SessionState;

      const missingResp = await engine.handleRequest({
        id: "cfg-missing",
        method: "sessions.configure",
        params: { sessionId: session.id, cwd: missingPath },
      });
      assert.equal(missingResp.ok, false);
      assert.match(missingResp.error ?? "", /does not exist/i);

      const fileResp = await engine.handleRequest({
        id: "cfg-file",
        method: "sessions.configure",
        params: { sessionId: session.id, cwd: filePath },
      });
      assert.equal(fileResp.ok, false);
      assert.match(fileResp.error ?? "", /not a directory/i);

      // Ensure session cwd remained unchanged
      const afterResp = await engine.handleRequest({
        id: "get-after",
        method: "sessions.get",
        params: { sessionId: session.id },
      });
      assert.equal(afterResp.ok, true);
      assert.equal((afterResp.result as SessionState).cwd, path.resolve(cwd));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
