import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_AGENT_ID,
  extractLeadingAgentMention,
  findAgentProfile,
  getAgentProfile,
  listAgents,
  listPrimaryAgents,
} from "./agents.js";
import { LocalCodeEngine } from "./engine.js";
import { buildSystemPrompt } from "./prompts.js";
import type { AgentProfile, SecurityLayerNumber, SecuritySeverity, SessionState } from "./protocol.js";
import type { ProviderChatRequest, ProviderChatResponse } from "./providers.js";
import { executeTool } from "./tools.js";

describe("built-in agents", () => {
  it("lists all 8 built-in agents (4 primary + 4 subagents)", () => {
    const all = listAgents();
    assert.equal(all.length, 8);

    const primary = all.filter((a) => a.role === "primary");
    const subagents = all.filter((a) => a.role === "subagent");

    assert.deepEqual(
      primary.map((a) => a.id),
      ["local-fast", "build", "plan", "local-heavy"]
    );
    assert.deepEqual(
      subagents.map((a) => a.id),
      ["explore", "general", "reviewer", "vision"]
    );
    assert.deepEqual(
      listPrimaryAgents().map((a) => a.id),
      ["local-fast", "build", "plan", "local-heavy"]
    );
    assert.equal(getAgentProfile().id, DEFAULT_AGENT_ID);
  });

  it("extracts leading @agent mentions while ignoring file references like @README.md", () => {
    const exploreHit = extractLeadingAgentMention("@explore find auth");
    assert.equal(exploreHit.agent?.id, "explore");
    assert.equal(exploreHit.remainingText, "find auth");

    const reviewerHit = extractLeadingAgentMention("  @Reviewer check security issues\nacross core");
    assert.equal(reviewerHit.agent?.id, "reviewer");
    assert.equal(reviewerHit.remainingText, "check security issues\nacross core");

    const fileRef = extractLeadingAgentMention("@README.md explain setup");
    assert.equal(fileRef.agent, undefined);
    assert.equal(fileRef.remainingText, "@README.md explain setup");

    const unknownRef = extractLeadingAgentMention("@unknown-agent do something");
    assert.equal(unknownRef.agent, undefined);
    assert.equal(unknownRef.remainingText, "@unknown-agent do something");

    // Bare @vision with no trailing text
    const bareVision = extractLeadingAgentMention("@vision");
    assert.equal(bareVision.agent?.id, "vision");
    assert.equal(bareVision.remainingText, "");

    // Strict lookup returns undefined for unknown agentId
    assert.equal(findAgentProfile("nonexistent-agent"), undefined);
    assert.equal(findAgentProfile("vision")?.id, "vision");
  });

  it("injects active agent section and read-only note in buildSystemPrompt while staying backward-compatible", () => {
    const basePrompt = buildSystemPrompt("lean", "/tmp/proj");
    assert.ok(!basePrompt.includes("Active Agent:"));

    const planAgent = getAgentProfile("plan");
    const planPrompt = buildSystemPrompt("full", "/tmp/proj", undefined, planAgent);
    assert.ok(planPrompt.includes("Active Agent: Plan (primary)"));
    assert.ok(planPrompt.includes(planAgent.systemInstructions));
    assert.ok(planPrompt.includes("Read-only"));

    const buildAgent = getAgentProfile("build");
    const buildPrompt = buildSystemPrompt("full", "/tmp/proj", undefined, buildAgent);
    assert.ok(buildPrompt.includes("Active Agent: Build (primary)"));
    assert.ok(!buildPrompt.includes("Read-only"));
  });

  it("blocks edit_file and run_command for read-only agents while allowing plan to edit PLAN.md", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-agents-tools-"));
    fs.writeFileSync(path.join(cwd, "app.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(cwd, "PLAN.md"), "# Plan\n- [ ] Task 1\n", "utf8");

    const securityEvents: Array<{
      layer: SecurityLayerNumber;
      severity: SecuritySeverity;
      action: string;
      detail: string;
    }> = [];

    const planAgent = getAgentProfile("plan");
    const exploreAgent = getAgentProfile("explore");

    // Plan agent cannot edit source code
    const planCodeEdit = await executeTool(
      {
        id: "t-plan-code",
        name: "edit_file",
        args: { path: "app.ts", target: "x = 1", replacement: "x = 2" },
      },
      {
        cwd,
        mode: "full",
        agent: planAgent,
        autoApprove: true,
        onSecurityEvent: (ev) => securityEvents.push(ev),
      }
    );
    assert.equal(planCodeEdit.ok, false);
    assert.equal(
      planCodeEdit.output,
      "Agent 'Plan' is read-only and cannot edit 'app.ts'."
    );
    assert.equal(securityEvents.at(-1)?.layer, 2);
    assert.equal(securityEvents.at(-1)?.severity, "blocked");
    assert.equal(securityEvents.at(-1)?.action, "agent.edit_denied");

    // Plan agent cannot run shell commands
    const planShell = await executeTool(
      {
        id: "t-plan-shell",
        name: "run_command",
        args: { command: "echo hello" },
      },
      {
        cwd,
        mode: "full",
        agent: planAgent,
        autoApprove: true,
        onSecurityEvent: (ev) => securityEvents.push(ev),
      }
    );
    assert.equal(planShell.ok, false);
    assert.equal(
      planShell.output,
      "Agent 'Plan' is read-only and cannot run shell commands."
    );
    assert.equal(securityEvents.at(-1)?.layer, 2);
    assert.equal(securityEvents.at(-1)?.severity, "blocked");
    assert.equal(securityEvents.at(-1)?.action, "agent.shell_denied");

    // Plan agent CAN edit PLAN.md when approved
    let approvalCalled = false;
    const planMdEdit = await executeTool(
      {
        id: "t-plan-md",
        name: "edit_file",
        args: { path: "PLAN.md", target: "- [ ] Task 1", replacement: "- [x] Task 1" },
      },
      {
        cwd,
        mode: "full",
        agent: planAgent,
        autoApprove: false,
        requestApproval: async () => {
          approvalCalled = true;
          return true;
        },
        onSecurityEvent: (ev) => securityEvents.push(ev),
      }
    );
    assert.equal(approvalCalled, true);
    assert.equal(planMdEdit.ok, true);
    assert.match(fs.readFileSync(path.join(cwd, "PLAN.md"), "utf8"), /- \[x\] Task 1/);

    // Explore agent cannot edit PLAN.md or run shell commands
    const exploreMdEdit = await executeTool(
      {
        id: "t-explore-md",
        name: "edit_file",
        args: { path: "PLAN.md", target: "- [x] Task 1", replacement: "- [ ] Task 1" },
      },
      {
        cwd,
        mode: "lean",
        agent: exploreAgent,
        autoApprove: true,
        onSecurityEvent: (ev) => securityEvents.push(ev),
      }
    );
    assert.equal(exploreMdEdit.ok, false);
    assert.equal(
      exploreMdEdit.output,
      "Agent 'Explore' is read-only and cannot edit 'PLAN.md'."
    );

    const exploreShell = await executeTool(
      {
        id: "t-explore-shell",
        name: "run_command",
        args: { command: "ls" },
      },
      {
        cwd,
        mode: "lean",
        agent: exploreAgent,
        autoApprove: true,
        onSecurityEvent: (ev) => securityEvents.push(ev),
      }
    );
    assert.equal(exploreShell.ok, false);
    assert.equal(
      exploreShell.output,
      "Agent 'Explore' is read-only and cannot run shell commands."
    );

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("wires agents.list, sessions.create, sessions.configure, and one-off @subagent turns in LocalCodeEngine", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-eng-agents-cwd-"));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-eng-agents-data-"));
    fs.writeFileSync(path.join(cwd, "auth.ts"), "export function checkAuth() { return true; }\n", "utf8");

    const observedRequests: Array<{ modelId: string; systemPrompt: string }> = [];
    let callCount = 0;

    const mockProvider = async (req: ProviderChatRequest): Promise<ProviderChatResponse> => {
      callCount++;
      observedRequests.push({ modelId: req.model.id, systemPrompt: req.systemPrompt });

      if (callCount === 1) {
        // Attempt an edit during an @explore turn — should be blocked by explore's read-only permissions
        return {
          content: "Trying to edit auth.ts",
          toolCalls: [
            {
              id: "tc-explore-edit",
              name: "edit_file",
              args: { path: "auth.ts", target: "return true;", replacement: "return false;" },
            },
          ],
        };
      }

      return {
        content: "Auth is implemented in auth.ts:1.",
        toolCalls: [],
      };
    };

    const engine = new LocalCodeEngine({
      dataDir,
      provider: mockProvider,
    });

    // 1. agents.list returns all 8 built-in agents
    const agentsResp = await engine.handleRequest({ id: "a1", method: "agents.list" });
    assert.equal(agentsResp.ok, true);
    const agents = agentsResp.result as AgentProfile[];
    assert.equal(agents.length, 8);

    // 2. sessions.create({ agentId: "plan" })
    const createResp = await engine.handleRequest({
      id: "c1",
      method: "sessions.create",
      params: { cwd, agentId: "plan" },
    });
    assert.equal(createResp.ok, true);
    const planSession = createResp.result as SessionState;
    assert.equal(planSession.agentId, "plan");
    assert.equal(planSession.modelId, "ollama/glm-4.7-flash");
    assert.equal(planSession.mode, "full");

    // 3. sessions.configure({ agentId: "local-heavy" })
    const configResp = await engine.handleRequest({
      id: "cfg1",
      method: "sessions.configure",
      params: { sessionId: planSession.id, agentId: "local-heavy" },
    });
    assert.equal(configResp.ok, true);
    const heavySession = configResp.result as SessionState;
    assert.equal(heavySession.agentId, "local-heavy");
    assert.equal(heavySession.modelId, "ollama/qwen3-coder:30b");
    assert.equal(heavySession.mode, "full");
    assert.equal(heavySession.metrics.modelId, "ollama/qwen3-coder:30b");
    assert.equal(heavySession.metrics.mode, "full");

    // 4. One-off @explore subagent turn uses explore model/prompt/permissions without overwriting session.agentId
    const sendResp = await engine.handleRequest({
      id: "s1",
      method: "chat.send",
      params: {
        sessionId: heavySession.id,
        text: "@explore find auth",
        autoApprove: true,
      },
    });
    assert.equal(sendResp.ok, true);
    const updatedSession = sendResp.result as SessionState;

    // Session primary agent/model/mode remain local-heavy
    assert.equal(updatedSession.agentId, "local-heavy");
    assert.equal(updatedSession.modelId, "ollama/qwen3-coder:30b");
    assert.equal(updatedSession.mode, "full");

    // Provider received explore's model and system prompt
    assert.equal(observedRequests[0]?.modelId, "ollama/qwen2.5-coder:7b");
    assert.ok(observedRequests[0]?.systemPrompt.includes("Active Agent: Explore (subagent)"));

    // Explore's read-only permissions blocked the edit to auth.ts
    assert.equal(
      fs.readFileSync(path.join(cwd, "auth.ts"), "utf8"),
      "export function checkAuth() { return true; }\n"
    );
    const toolMsg = updatedSession.messages.find((m) => m.role === "tool");
    assert.ok(toolMsg?.content.includes("Agent 'Explore' is read-only and cannot edit 'auth.ts'."));

    // 5. Strict agentId validation rejects typos in sessions.configure and chat.send
    const badCfg = await engine.handleRequest({
      id: "cfg-bad-agent",
      method: "sessions.configure",
      params: { sessionId: heavySession.id, agentId: "typo-agent" },
    });
    assert.equal(badCfg.ok, false);
    assert.match(badCfg.error ?? "", /Unknown agent/i);

    const badSend = await engine.handleRequest({
      id: "send-bad-agent",
      method: "chat.send",
      params: { sessionId: heavySession.id, text: "hi", agentId: "typo-agent" },
    });
    assert.equal(badSend.ok, false);
    assert.match(badSend.error ?? "", /Unknown agent/i);

    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});
