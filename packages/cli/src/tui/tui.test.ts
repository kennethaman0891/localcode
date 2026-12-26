import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ModelConfig, ProposedDiff, SessionState } from "@localcode/core";
import { extractFileMentions } from "../mentions.js";
import { ScreenBuffer, stringDisplayWidth, wrapText } from "./buffer.js";
import { measureComposerHeight } from "./components/composer.js";
import { getFilteredModalItems } from "./components/modals.js";
import { renderDiffLines } from "./components/tools.js";
import { copyToClipboardOsc52, InputParser, parseInputSequence } from "./input.js";
import { resolveKeyAction } from "./keybinds.js";
import { renderFrame } from "./layout/session.js";
import { renderMarkdownToLines } from "./markdown.js";
import {
  applyAgentEvent,
  applyPopoverSelection,
  composerInsertText,
  createInitialTuiState,
  openModal,
  pushToast,
  updatePopoverFromComposer,
} from "./state.js";
import { getTheme, THEMES } from "./theme.js";
import type { ModalKind, TuiState } from "./types.js";

function makeFixtureState(): TuiState {
  const models: ModelConfig[] = [
    {
      id: "ollama/qwen3.5:9b-mlx",
      label: "Qwen 3.5 9B MLX (Default)",
      provider: "ollama",
      model: "qwen3.5:9b-mlx",
      baseUrl: "http://127.0.0.1:11434",
      defaultMode: "lean",
      contextLimit: 32768,
      tier: "local-fast",
      supportsVision: true,
    },
    {
      id: "9router/auto-coding",
      label: "9Router Auto Coding",
      provider: "openai-compat",
      model: "auto-coding",
      baseUrl: "http://127.0.0.1:20128/v1",
      defaultMode: "full",
      contextLimit: 128000,
      tier: "cloud",
    },
  ];

  const session: SessionState = {
    id: "ses_12345678",
    title: "Fix streaming parser",
    cwd: "/Users/test/localcode",
    modelId: "ollama/qwen3.5:9b-mlx",
    mode: "lean",
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:05:00Z",
    messageCount: 0,
    messages: [],
    checkpoints: [
      {
        id: "cp_1",
        label: "Before edit providers.ts",
        createdAt: "2026-12-26T10:02:00Z",
        gitRef: "a1b2c3d",
      },
    ],
    changedFiles: ["packages/core/src/providers.ts"],
    metrics: {
      modelId: "ollama/qwen3.5:9b-mlx",
      mode: "lean",
      contextTokensEstimate: 4200,
      contextLimit: 32768,
      lastTurnDurationMs: 1400,
      lastTokensPerSec: 42.3,
      ollamaHealth: {
        reachable: true,
        loadedModel: "qwen3.5:9b-mlx",
        processor: "100% GPU",
        sizeVramBytes: 5.8 * 1024 ** 3,
        sizeTotalBytes: 6.0 * 1024 ** 3,
      },
    },
  };

  const state = createInitialTuiState({
    cwd: "/Users/test/localcode",
    version: "0.1.0",
    session,
    models,
    sessionsList: [
      {
        id: "ses_12345678",
        title: "Fix streaming parser",
        cwd: "/Users/test/localcode",
        modelId: "ollama/qwen3.5:9b-mlx",
        mode: "lean",
        createdAt: "2026-12-26T10:00:00Z",
        updatedAt: "2026-12-26T10:05:00Z",
        messageCount: 4,
      },
    ],
    planTasks: [
      { id: "T1", title: "Core protocol", done: true, files: ["protocol.ts"], rawLine: "" },
      { id: "T2", title: "TUI redesign", done: false, files: ["app.ts"], rawLine: "" },
    ],
    workspaceFiles: [
      "packages/core/src/providers.ts",
      "packages/cli/src/index.ts",
      "README.md",
    ],
  });

  state.systemRecommendation = {
    hardware: {
      platform: "darwin",
      arch: "arm64",
      cpuModel: "Apple M3 Max",
      cpuCores: 14,
      totalMemoryGb: 36,
      freeMemoryGb: 24,
      isAppleSilicon: true,
      gpuName: "Apple M3 Max",
      gpuMemoryGb: 27,
      usableGpuBudgetGb: 27,
    },
    installedOllamaModels: ["qwen3.5:9b-mlx"],
    recommendations: [
      {
        model: models[0]!,
        fit: "ideal",
        score: 98,
        installed: true,
        isBestPrimary: true,
        isBestFast: true,
        isBestVision: true,
        reason: "Ideal fit for 27 GB GPU budget; already installed locally",
      },
      {
        model: models[1]!,
        fit: "cloud",
        score: 85,
        installed: false,
        isBestHeavy: true,
        reason: "Cloud escalation tier with 128k context",
      },
    ],
    bestPrimaryId: "ollama/qwen3.5:9b-mlx",
    bestFastId: "ollama/qwen3.5:9b-mlx",
    bestHeavyId: "9router/auto-coding",
    bestVisionId: "ollama/qwen3.5:9b-mlx",
    summary: "Apple M3 Max (36 GB RAM)",
  };

  return state;
}

describe("tui/buffer.ts — ScreenBuffer & synchronized diff output", () => {
  it("renders text, split borders, and emits synchronized ANSI diff only for changed cells", () => {
    const theme = getTheme("localcode");
    const buf1 = new ScreenBuffer(40, 6, theme.background, theme.text);
    buf1.drawSplitBorderLeft({ x: 0, y: 0, width: 20, height: 3 }, theme.secondary, theme.backgroundPanel, true);
    buf1.writeText(2, 0, "Hello LocalCode", { fg: theme.text, bg: theme.backgroundPanel, bold: true });

    const firstFrame = buf1.diffToAnsi(null, "truecolor", { x: 17, y: 0 });
    assert.ok(firstFrame.startsWith("\x1b[?2026h"));
    assert.ok(firstFrame.endsWith("\x1b[?2026l"));
    assert.match(buf1.toPlainLines()[0]!, /^┃ Hello LocalCode/);
    assert.match(buf1.toPlainLines()[2]!, /^╹/);

    // Unchanged frame emits minimal/empty diff
    const buf2 = buf1.clone();
    const unchanged = buf2.diffToAnsi(buf1, "truecolor", { x: 17, y: 0 });
    assert.ok(unchanged.length < firstFrame.length);

    // NO_COLOR mode emits no 38;2 / 48;2 color sequences
    const mono = buf1.diffToAnsi(null, "none", null);
    assert.equal(mono.includes("38;2;"), false);
    assert.equal(mono.includes("48;2;"), false);
  });

  it("handles Unicode display width and text wrapping cleanly", () => {
    assert.equal(stringDisplayWidth("hello"), 5);
    assert.equal(stringDisplayWidth("中文"), 4);
    const wrapped = wrapText("alpha beta gamma delta", 10);
    assert.ok(wrapped.length >= 2);
    for (const line of wrapped) {
      assert.ok(stringDisplayWidth(line) <= 10);
    }
  });
});

describe("tui/input.ts — ANSI keys, Kitty Shift+Enter, SGR mouse, bracketed paste", () => {
  it("parses arrows, ctrl chords, Kitty Shift+Enter, SGR wheel, and chunk-spanning paste", () => {
    const events = parseInputSequence("\x1b[A\x1b[13;2u\x10\x1b[<64;10;5M");
    assert.equal(events.length, 4);
    assert.equal(events[0]?.type, "key");
    if (events[0]?.type === "key") assert.equal(events[0].name, "up");
    if (events[1]?.type === "key") {
      assert.equal(events[1].name, "enter");
      assert.equal(events[1].shift, true);
    }
    if (events[2]?.type === "key") {
      assert.equal(events[2].ctrl, true);
      assert.equal(events[2].char, "p");
    }
    assert.equal(events[3]?.type, "mouse");
    if (events[3]?.type === "mouse") {
      assert.equal(events[3].action, "wheel_up");
      assert.equal(events[3].x, 9);
      assert.equal(events[3].y, 4);
    }

    // Chunk-spanning bracketed paste
    const parser = new InputParser();
    assert.deepEqual(parser.feed("\x1b[200~hello "), []);
    const pasted = parser.feed("world\nline2\x1b[201~");
    assert.deepEqual(pasted, [{ type: "paste", text: "hello world\nline2" }]);

    // OSC 52 clipboard helper
    assert.ok(copyToClipboardOsc52("abc").startsWith("\x1b]52;c;"));
  });
});

describe("tui/keybinds.ts — Leader chord and global shortcuts", () => {
  it("dispatches ctrl+x leader chords and direct shortcuts", () => {
    const baseCtx = {
      leaderPending: false,
      hasModal: false,
      hasPopover: false,
      hasPendingCard: false,
      composerEmpty: true,
      turnInFlight: false,
    };

    const start = resolveKeyAction(
      { type: "key", name: "char", char: "x", ctrl: true, alt: false, shift: false, raw: "\x18" },
      baseCtx
    );
    assert.equal(start.startLeader, true);

    const chord = resolveKeyAction(
      { type: "key", name: "char", char: "m", ctrl: false, alt: false, shift: false, raw: "m" },
      { ...baseCtx, leaderPending: true }
    );
    assert.equal(chord.action, "model_list");
    assert.equal(chord.cancelLeader, true);

    const tabAgent = resolveKeyAction(
      { type: "key", name: "tab", ctrl: false, alt: false, shift: false, raw: "\t" },
      baseCtx
    );
    assert.equal(tabAgent.action, "cycle_agent");
  });
});

describe("tui/markdown.ts & tools.ts — Markdown, <think>, and split/unified diffs", () => {
  it("renders <think> blocks expanded or collapsed and highlights fenced code", () => {
    const theme = getTheme("localcode");
    const md = "<think>checking edge cases</think>\n# Heading\n```ts\nconst x = 42;\n```";

    const expanded = renderMarkdownToLines(md, 60, theme, { showThinking: true });
    const expandedText = expanded.map((l) => l.spans.map((s) => s.text).join("")).join("\n");
    assert.match(expandedText, /Thinking/);
    assert.match(expandedText, /checking edge cases/);
    assert.match(expandedText, /const x = 42;/);

    const collapsed = renderMarkdownToLines(md, 60, theme, { showThinking: false });
    const collapsedText = collapsed.map((l) => l.spans.map((s) => s.text).join("")).join("\n");
    assert.match(collapsedText, /Thinking hidden/);
  });

  it("renders both unified and split diffs cleanly", () => {
    const theme = getTheme("localcode");
    const diff: ProposedDiff = {
      id: "d1",
      path: "src/app.ts",
      before: "const a = 1;\n",
      after: "const a = 2;\n",
      unifiedDiff: "@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;",
      addedLines: 1,
      removedLines: 1,
    };

    const unified = renderDiffLines(diff, 70, theme, "unified");
    assert.ok(unified.length >= 2);
    const split = renderDiffLines(diff, 110, theme, "split");
    assert.ok(split.length >= 1);
  });
});

describe("tui/layout & state — End-to-end frame rendering across Home, Wide, Narrow, and Modals", () => {
  it("renders Home screen with wordmark, centered composer, tips, and footer", () => {
    const state = makeFixtureState();
    const theme = getTheme("localcode");
    const buf = new ScreenBuffer(130, 36, theme.background, theme.text);
    const res = renderFrame(buf, state, theme);
    const fullText = buf.toPlainLines().join("\n");

    assert.ok(res.cursorPos !== null);
    assert.ok(res.composerRect.height >= 6, "Expected spacious composer height >= 6");
    assert.match(fullText, /LEAN/);
    assert.match(fullText, /Qwen 3\.5 9B MLX/);
    assert.match(fullText, /100% GPU/);
    assert.match(fullText, /Tip:/);
    assert.match(fullText, /ctrl\+p commands/);
    const tipLine = buf.toPlainLines().find((l) => l.includes("Tip:")) ?? "";
    assert.equal(tipLine.includes("…"), false, `Tip should not truncate: ${tipLine}`);
  });

  it("streams events and renders Wide Active Session with docked 42-col sidebar, diffs, approval card, popover, and toasts", () => {
    const state = makeFixtureState();
    state.screen = "session";
    state.entries.push({
      kind: "user",
      id: "u1",
      text: "Fix @packages/core/src/providers.ts",
      attachedFiles: ["packages/core/src/providers.ts"],
      missingFiles: [],
      mode: "lean",
      isCloud: false,
      createdAt: "2026-12-26T10:01:00Z",
    });

    applyAgentEvent(state, {
      type: "turn.start",
      sessionId: state.session.id,
      turnId: "t1",
      modelId: state.session.modelId,
      mode: "lean",
    });
    applyAgentEvent(state, {
      type: "token.delta",
      sessionId: state.session.id,
      turnId: "t1",
      delta: "Buffering partial SSE lines now.",
    });
    applyAgentEvent(state, {
      type: "tool.call",
      sessionId: state.session.id,
      turnId: "t1",
      tool: { id: "tc1", name: "read_file", args: { path: "packages/core/src/providers.ts" } },
    });
    applyAgentEvent(state, {
      type: "tool.result",
      sessionId: state.session.id,
      turnId: "t1",
      toolCallId: "tc1",
      name: "read_file",
      ok: true,
      output: "ok",
      durationMs: 25,
    });
    applyAgentEvent(state, {
      type: "tool.approval_required",
      sessionId: state.session.id,
      approvalId: "ap1",
      tool: { id: "tc2", name: "run_command", args: { command: "npm test" } },
    });
    pushToast(state, "Checkpoint cp_1 saved", "info");

    // Also test `/` popover
    composerInsertText(state, "/mo");
    updatePopoverFromComposer(state);
    assert.equal(state.popover?.kind, "command");
    assert.ok((state.popover?.items.length ?? 0) >= 1);

    const theme = getTheme("localcode");
    const buf = new ScreenBuffer(140, 40, theme.background, theme.text);
    renderFrame(buf, state, theme);
    const fullText = buf.toPlainLines().join("\n");

    assert.match(fullText, /Fix streaming parser/);
    assert.match(fullText, /Buffering partial SSE lines now/);
    assert.match(fullText, /Approval Required/);
    assert.match(fullText, /Allow once/);
    assert.match(fullText, /Context/);
    assert.match(fullText, /Runtime/);
    assert.match(fullText, /Checkpoints/);
    assert.match(fullText, /Plan/);
    assert.match(fullText, /Modified Files/);
    assert.match(fullText, /Checkpoint cp_1 saved/);

    // Verify popover selection works
    const picked = applyPopoverSelection(state);
    assert.ok(picked !== null);
    assert.equal(state.popover, null);

    // Verify `@explore` subagent appears in `@` autocomplete popover
    const mentionState = makeFixtureState();
    composerInsertText(mentionState, "@exp");
    updatePopoverFromComposer(mentionState);
    assert.equal(mentionState.popover?.kind, "file");
    assert.ok(
      mentionState.popover?.items.some((item) => item.value === "@explore "),
      "Expected @explore in @ autocomplete popover"
    );
  });

  it("hides right sidebar in narrow mode (< 120 cols) and renders compact header metrics", () => {
    const state = makeFixtureState();
    state.screen = "session";
    const theme = getTheme("localcode");
    const buf = new ScreenBuffer(90, 28, theme.background, theme.text);
    renderFrame(buf, state, theme);
    const headerBlock = buf.toPlainLines().slice(0, 3).join("\n");
    assert.match(headerBlock, /ctx 13%/);
    assert.match(headerBlock, /cp 1/);
  });

  it("renders all 10 modals and all 8 themes without errors", () => {
    const modalKinds: ModalKind[] = [
      "command_palette",
      "agent_picker",
      "model_picker",
      "recommender",
      "session_list",
      "timeline",
      "plan_viewer",
      "theme_picker",
      "status",
      "help",
    ];

    for (const kind of modalKinds) {
      const state = makeFixtureState();
      state.screen = "session";
      openModal(state, kind);
      const items = getFilteredModalItems(state);
      if (kind !== "status" && kind !== "help") {
        assert.ok(items.length > 0, `Expected items for modal ${kind}`);
      }
      const theme = getTheme("localcode");
      const buf = new ScreenBuffer(120, 34, theme.background, theme.text);
      renderFrame(buf, state, theme);
      const text = buf.toPlainLines().join("\n");
      assert.match(text, /esc/);
      if (kind === "recommender") {
        assert.match(text, /Apple M3 Max/);
        assert.match(text, /36 GB RAM/);
        assert.match(text, /\[★ BEST\]/);
        assert.match(text, /\[INSTALLED\]/);
        assert.match(text, /\[VISION\]/);
      }
      if (kind === "model_picker") {
        assert.match(text, /★ REC/);
        assert.match(text, /\[VISION\]/);
      }
    }

    assert.equal(THEMES.length, 8);
    for (const theme of THEMES) {
      const state = makeFixtureState();
      const buf = new ScreenBuffer(100, 30, theme.background, theme.text);
      renderFrame(buf, state, theme);
      assert.equal(buf.toPlainLines().length, 30);
    }
  });

  it("renders screenshot chips in composer and user transcript and detects image mentions/paths", () => {
    const state = makeFixtureState();
    state.screen = "session";
    const baseHeight = measureComposerHeight(state, 90);
    state.composer.attachedImages = ["/tmp/mockup.png"];
    const withImageHeight = measureComposerHeight(state, 90);
    assert.equal(withImageHeight, baseHeight + 1);

    state.entries.push({
      kind: "user",
      id: "u-img",
      text: "Fix layout alignment",
      attachedFiles: [],
      attachedImages: ["/Users/test/Desktop/bug-shot.png"],
      missingFiles: [],
      mode: "lean",
      isCloud: false,
      createdAt: "2026-12-26T10:03:00Z",
    });

    const theme = getTheme("localcode");
    const buf = new ScreenBuffer(120, 34, theme.background, theme.text);
    renderFrame(buf, state, theme);
    const fullText = buf.toPlainLines().join("\n");
    assert.match(fullText, /\[🖼 mockup\.png\]/);
    assert.match(fullText, /\[🖼 bug-shot\.png\]/);

    // Test extractFileMentions image detection (@mention, escaped absolute path, quoted absolute path)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-tui-img-"));
    try {
      const relImg = path.join(tmpDir, "ui.png");
      const spacedImg = path.join(tmpDir, "Screenshot 2026.png");
      const quotedImg = path.join(tmpDir, "second shot.webp");
      const codeFile = path.join(tmpDir, "app.ts");
      fs.writeFileSync(relImg, "png");
      fs.writeFileSync(spacedImg, "png");
      fs.writeFileSync(quotedImg, "webp");
      fs.writeFileSync(codeFile, "export {};\n");

      const escapedSpaced = spacedImg.replace(/ /g, "\\ ");
      const res = extractFileMentions(
        `Check @ui.png and @app.ts and ${escapedSpaced} and '${quotedImg}'`,
        tmpDir
      );
      assert.deepEqual(res.attachedFiles, ["app.ts"]);
      assert.deepEqual(res.attachedImages, ["ui.png", quotedImg, spacedImg]);
      assert.deepEqual(res.missingFiles, []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles security.alert events and renders 7-Layer Security Shield in status modal", () => {
    const state = makeFixtureState();
    state.securityStatus = {
      layers: [
        { layer: 1, name: "Workspace & Symlink Containment", active: true, summary: "" },
        { layer: 2, name: "Command Policy & Risk Firewall", active: true, summary: "" },
        { layer: 3, name: "Child Process Env Isolation", active: true, summary: "" },
        { layer: 4, name: "Secret & Credential Redaction (DLP)", active: true, summary: "" },
        { layer: 5, name: "Prompt Injection Shield", active: true, summary: "" },
        { layer: 6, name: "Daemon Transport & Origin Hardening", active: true, summary: "" },
        { layer: 7, name: "Hash-Chained Security Audit Log", active: true, summary: "" },
      ],
      auditLogPath: "/tmp/security-audit.jsonl",
      auditChainValid: true,
      totalEvents: 0,
      blockedCount: 0,
      redactionCount: 0,
      recentEvents: [],
    };

    const changed1 = applyAgentEvent(state, {
      type: "security.alert",
      sessionId: state.session.id,
      event: {
        id: "sec_1",
        timestamp: new Date().toISOString(),
        layer: 2,
        layerName: "Command Policy & Risk Firewall",
        severity: "blocked",
        action: "command.blocked",
        detail: "Blocked destructive rm -rf /",
        prevHash: "0".repeat(64),
        hash: "a".repeat(64),
      },
    });
    assert.equal(changed1, true);
    assert.equal(state.securityStatus.totalEvents, 1);
    assert.equal(state.securityStatus.blockedCount, 1);
    assert.equal(state.securityStatus.redactionCount, 0);
    assert.equal(state.securityStatus.recentEvents[0]?.id, "sec_1");
    assert.equal(state.toasts[state.toasts.length - 1]?.variant, "error");
    assert.equal(state.toasts[state.toasts.length - 1]?.title, "Security Layer 2");

    const changed2 = applyAgentEvent(state, {
      type: "security.alert",
      sessionId: state.session.id,
      event: {
        id: "sec_2",
        timestamp: new Date().toISOString(),
        layer: 4,
        layerName: "Secret & Credential Redaction (DLP)",
        severity: "warning",
        action: "dlp.redacted",
        detail: "Redacted 1 secret",
        prevHash: "a".repeat(64),
        hash: "b".repeat(64),
      },
    });
    assert.equal(changed2, true);
    assert.equal(state.securityStatus.totalEvents, 2);
    assert.equal(state.securityStatus.blockedCount, 1);
    assert.equal(state.securityStatus.redactionCount, 1);
    assert.equal(state.securityStatus.recentEvents[0]?.id, "sec_2");
    assert.equal(state.toasts[state.toasts.length - 1]?.variant, "warning");

    openModal(state, "status");
    const theme = getTheme("localcode");
    const buf = new ScreenBuffer(100, 30, theme.background, theme.text);
    renderFrame(buf, state, theme);
    const text = buf.toPlainLines().join("\n");
    assert.match(text, /7-LAYER SECURITY SHIELD/);
    assert.match(text, /7\/7 Layers Active/);
    assert.match(text, /✓ Verified/);
    assert.match(text, /Blocked: 1 · Redacted: 1/);
    assert.match(text, /✓ L1 Workspace & Symlink/);
    assert.match(text, /✓ L7 Hash-Chained Audit/);
  });
});
