import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { WebSocket } from "ws";
import { startDaemonServer } from "./daemon.js";
import { LocalCodeEngine } from "./engine.js";
import type { AgentEvent, ClientRequest, PlanTask, ServerResponse, SessionState } from "./protocol.js";

function createWsRpcClient(ws: WebSocket) {
  const pending = new Map<string, (resp: ServerResponse) => void>();
  const events: AgentEvent[] = [];

  ws.on("message", (raw) => {
    const parsed = JSON.parse(raw.toString("utf8")) as ServerResponse | AgentEvent;
    if ("id" in parsed && "ok" in parsed) {
      const resolve = pending.get(parsed.id);
      if (resolve) {
        pending.delete(parsed.id);
        resolve(parsed);
      }
    } else if ("type" in parsed) {
      events.push(parsed);
    }
  });

  const call = (req: ClientRequest): Promise<ServerResponse> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(req.id);
        reject(new Error(`RPC timeout for ${req.method} (${req.id})`));
      }, 5000);

      pending.set(req.id, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });

      ws.send(JSON.stringify(req), (err) => {
        if (err) {
          clearTimeout(timer);
          pending.delete(req.id);
          reject(err);
        }
      });
    });

  return { call, events };
}

describe("Daemon WebSocket integration", () => {
  it("handles models.list, sessions.create, plan.read, files.list, and sessions.clear over WebSocket", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-e2e-data-"));
    const demoDir = "/Users/kennethaman/ollama-workflow-demo";
    const fallbackDir = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-e2e-cwd-"));
    const targetCwd = fs.existsSync(path.join(demoDir, "PLAN.md")) ? demoDir : fallbackDir;

    if (targetCwd === fallbackDir) {
      fs.writeFileSync(
        path.join(fallbackDir, "PLAN.md"),
        "- [ ] **T1 — Sample task**\n  - Files: index.ts\n",
        "utf8"
      );
      fs.writeFileSync(path.join(fallbackDir, "index.ts"), "export const ok = true;\n", "utf8");
    }

    const engine = new LocalCodeEngine({ dataDir });
    const daemon = await startDaemonServer({ port: 0, host: "127.0.0.1", engine });
    let ws: WebSocket | undefined;

    try {
      ws = new WebSocket(`ws://${daemon.host}:${daemon.port}`);
      await new Promise<void>((resolve, reject) => {
        ws!.once("open", () => resolve());
        ws!.once("error", reject);
      });

      const rpc = createWsRpcClient(ws);

      // 1. models.list
      const modelsResp = await rpc.call({ id: "req-models", method: "models.list" });
      assert.equal(modelsResp.ok, true);
      assert.ok(Array.isArray(modelsResp.result));
      assert.ok((modelsResp.result as unknown[]).length > 0);

      // 2. sessions.create
      const createResp = await rpc.call({
        id: "req-create",
        method: "sessions.create",
        params: { cwd: targetCwd, title: "E2E Integration Session" },
      });
      assert.equal(createResp.ok, true);
      const session = createResp.result as SessionState;
      assert.equal(session.cwd, path.resolve(targetCwd));
      assert.equal(session.title, "E2E Integration Session");

      // 3. plan.read
      const planResp = await rpc.call({
        id: "req-plan",
        method: "plan.read",
        params: { cwd: targetCwd },
      });
      assert.equal(planResp.ok, true);
      const planData = planResp.result as { path: string | null; tasks: PlanTask[] };
      assert.equal(planData.path, "PLAN.md");
      assert.ok(planData.tasks.length > 0);

      // 4. files.list
      const filesResp = await rpc.call({
        id: "req-files",
        method: "files.list",
        params: { cwd: targetCwd },
      });
      assert.equal(filesResp.ok, true);
      const files = filesResp.result as string[];
      assert.ok(Array.isArray(files));
      assert.ok(files.includes("PLAN.md"));

      // 5. sessions.clear
      const clearResp = await rpc.call({
        id: "req-clear",
        method: "sessions.clear",
        params: { sessionId: session.id },
      });
      assert.equal(clearResp.ok, true);
      const cleared = clearResp.result as SessionState;
      assert.equal(cleared.id, session.id);
      assert.equal(cleared.messages.length, 0);

      // Verify session.state events were broadcast to the WS client
      assert.ok(rpc.events.some((ev) => ev.type === "session.state" && ev.session.id === session.id));
    } finally {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
      await daemon.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(fallbackDir, { recursive: true, force: true });
    }
  });
});
