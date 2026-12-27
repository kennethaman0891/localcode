import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ModelConfig, ProposedDiff, SessionState } from "@localcode/core";
import { extractFileMentions } from "../mentions.js";
import { parseSlashCommand } from "../commands.js";
import type { LocalCodeClient } from "../client.js";
import { handleSlashCommandInTui } from "./app.js";
import { ScreenBuffer, stringDisplayWidth, wrapText } from "./buffer.js";
import {
  extractAttachedFiles,
  getComposerImageHitboxes,
  measureComposerHeight,
  renderComposer,
} from "./components/composer.js";
import { getFilteredModalItems, getModalHitboxes } from "./components/modals.js";
import { getPopoverHitboxes } from "./components/popover.js";
import { renderDiffLines, renderToolRecordLines } from "./components/tools.js";
import { getJumpToBottomHitbox, renderTranscriptViewport } from "./components/transcript.js";
import { copyToClipboardOsc52, InputParser, parseInputSequence } from "./input.js";
import { resolveKeyAction } from "./keybinds.js";
import { getSidebarToggleHitboxes } from "./layout/header.js";
import { HOME_TIPS } from "./layout/home.js";
import { renderFrame } from "./layout/session.js";
import { renderMarkdownToLines } from "./markdown.js";
import {
  applyAgentEvent,
  applyPopoverSelection,
  composerBackspace,
  composerDelete,
  composerInsertText,
  createInitialTuiState,
  hydrateTranscriptFromSession,
  openModal,
  pushToast,
  updatePopoverFromComposer,
} from "./state.js";
import {
  classifyThermalState,
  computeCpuUsagePct,
  getHighUsageWarnings,
  hasHighUsageWarning,
  HIGH_USAGE_THRESHOLD,
  parseIoregGpuUtilization,
  parseLinuxThermalTemp,
  parseMacBatteryTemp,
  parseNvidiaSmiOutput,
  renderSparkline,
} from "./telemetry.js";
import { getTheme, THEMES } from "./theme.js";
import type { ModalKind, SystemVitals, TuiState } from "./types.js";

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

    const defaultShown = renderMarkdownToLines(md, 60, theme);
    const defaultText = defaultShown.map((l) => l.spans.map((s) => s.text).join("")).join("\n");
    assert.match(defaultText, /Thinking/);
    assert.match(defaultText, /checking edge cases/);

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

  it("renders spacious aligned Commands popover with smart prefix ranking and query-change reset", () => {
    const state = makeFixtureState();
    state.screen = "session";
    const theme = getTheme("localcode");

    // Typing `/` opens all 21 commands; wide screen renders full descriptions & footer hints
    composerInsertText(state, "/");
    assert.equal(state.popover?.kind, "command");
    assert.equal(state.popover?.items.length, 21);

    const wideBuf = new ScreenBuffer(140, 40, theme.background, theme.text);
    renderFrame(wideBuf, state, theme);
    const wideText = wideBuf.toPlainLines().join("\n");
    assert.match(wideText, /Commands/);
    assert.match(wideText, /Pick active local agent \(primary & subagents\)/);
    assert.match(wideText, /enter run/);

    // Move selection down, then type `s`: selection resets to 0 and `/sessions` is #1
    state.popover!.selectedIndex = 4;
    composerInsertText(state, "s");
    assert.equal(state.popover?.selectedIndex, 0);
    assert.equal(state.popover?.items[0]?.id, "/sessions");

    // Also renders cleanly on compact & Home viewports without throwing or clipping
    for (const [w, h, screen] of [
      [120, 34, "home"],
      [80, 24, "session"],
      [48, 14, "session"],
    ] as const) {
      state.screen = screen;
      const b = new ScreenBuffer(w, h, theme.background, theme.text);
      renderFrame(b, state, theme);
      const out = b.toPlainLines().join("\n");
      assert.match(out, /\/sessions/);
    }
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

  it("renders Command Palette with spacious 3-column aligned layout, category spacers, and narrow fallback", () => {
    const state = makeFixtureState();
    state.screen = "session";
    openModal(state, "command_palette");
    const theme = getTheme("localcode");

    // Wide 120x34 viewport
    const wideBuf = new ScreenBuffer(120, 34, theme.background, theme.text);
    renderFrame(wideBuf, state, theme);
    const wideLines = wideBuf.toPlainLines();
    const wideText = wideLines.join("\n");

    // Switch Local Agent is not truncated
    assert.match(wideText, /Switch Local Agent/);
    assert.equal(wideText.includes("Switch Local…"), false);

    // Long-description commands still show their shortcuts
    const recLine = wideLines.find((l) => l.includes("Recommend Models for Hardware")) ?? "";
    assert.match(recLine, /Ctrl\+X R/, `Expected Ctrl+X R on line: ${recLine}`);

    const shotLine = wideLines.find((l) => l.includes("Attach Clipboard Screenshot")) ?? "";
    assert.match(shotLine, /Ctrl\+X V/, `Expected Ctrl+X V on line: ${shotLine}`);

    // Blank spacer row between SESSION and MODEL categories
    const sessionIdx = wideLines.findIndex((l) => l.includes("SESSION"));
    const modelIdx = wideLines.findIndex((l) => l.includes("MODEL"));
    assert.ok(sessionIdx >= 0 && modelIdx > sessionIdx, "Expected SESSION and MODEL headers");
    const lineAboveModel = wideLines[modelIdx - 1] ?? "";
    const innerContentAboveModel = lineAboveModel.replace(/^[^│]*│/, "").replace(/│[^│]*$/, "").trim();
    assert.equal(
      innerContentAboveModel,
      "",
      `Expected blank spacer row above MODEL header, got: ${JSON.stringify(lineAboveModel)}`
    );

    // Shortcuts are right-aligned at the exact same ending column
    const newSessionLine = wideLines.find((l) => l.includes("New session")) ?? "";
    const cycleAgentLine = wideLines.find((l) => l.includes("Cycle Primary Agent")) ?? "";
    const endCol = (line: string, token: string) => {
      const idx = line.indexOf(token);
      assert.ok(idx >= 0, `Expected ${token} in line: ${line}`);
      return idx + token.length;
    };
    const colNew = endCol(newSessionLine, "Ctrl+X N");
    const colTab = endCol(cycleAgentLine, "Tab");
    const colRec = endCol(recLine, "Ctrl+X R");
    const colShot = endCol(shotLine, "Ctrl+X V");
    assert.equal(colTab, colNew, "Expected Tab shortcut to right-align with Ctrl+X N");
    assert.equal(colRec, colNew, "Expected Ctrl+X R shortcut to right-align with Ctrl+X N");
    assert.equal(colShot, colNew, "Expected Ctrl+X V shortcut to right-align with Ctrl+X N");

    // Narrow 60x20 viewport renders cleanly and preserves shortcuts
    const narrowBuf = new ScreenBuffer(60, 20, theme.background, theme.text);
    renderFrame(narrowBuf, state, theme);
    const narrowLines = narrowBuf.toPlainLines();
    assert.equal(narrowLines.length, 20);
    const narrowText = narrowLines.join("\n");
    assert.match(narrowText, /Command Palette/);
    assert.match(narrowText, /Ctrl\+X N/);
  });

  it("renders screenshot chips in composer and user transcript, supports removal, and detects image mentions/paths", () => {
    const state = makeFixtureState();
    state.screen = "session";
    const baseHeight = measureComposerHeight(state, 90);
    state.composer.attachedImages = ["/tmp/clipboard-1798316983028.png"];
    const withImageHeight = measureComposerHeight(state, 90);
    assert.equal(withImageHeight, baseHeight + 2);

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
    assert.match(fullText, /▣ Image #1/);
    assert.match(fullText, /×/);
    assert.match(fullText, /⌫ remove/);
    assert.match(fullText, /▣ bug-shot\.png/);
    assert.equal(getComposerImageHitboxes().length, 1);

    // Backspace at cursor 0 removes the attached image cleanly
    const removed = composerBackspace(state);
    assert.equal(removed, "/tmp/clipboard-1798316983028.png");
    assert.deepEqual(state.composer.attachedImages, []);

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

  it("parses telemetry inputs, sparklines, thermal states, and >90% usage warnings", () => {
    assert.equal(HIGH_USAGE_THRESHOLD, 90);

    // CPU delta calculation
    const prev: os.CpuInfo[] = [
      { model: "M3", speed: 3000, times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 } },
      { model: "M3", speed: 3000, times: { user: 200, nice: 0, sys: 100, idle: 700, irq: 0 } },
    ];
    const curr: os.CpuInfo[] = [
      { model: "M3", speed: 3000, times: { user: 170, nice: 0, sys: 80, idle: 850, irq: 0 } },
      { model: "M3", speed: 3000, times: { user: 250, nice: 0, sys: 100, idle: 750, irq: 0 } },
    ];
    // Core 0: busy +100 / total +100; Core 1: busy +50 / total +100 => 150/200 = 75%
    assert.equal(computeCpuUsagePct(prev, curr), 75);
    assert.equal(computeCpuUsagePct(prev, prev), 0);

    // macOS ioreg GPU utilization
    assert.equal(
      parseIoregGpuUtilization(`"PerformanceStatistics" = {"Device Utilization %"=47,"Renderer Utilization %"=35}`),
      47
    );
    assert.equal(
      parseIoregGpuUtilization(`"PerformanceStatistics" = {"Renderer Utilization %"=63}`),
      63
    );
    assert.equal(parseIoregGpuUtilization("no metrics here"), null);

    // nvidia-smi output
    assert.deepEqual(parseNvidiaSmiOutput("82, 68\n"), { gpuUsagePct: 82, temperatureC: 68 });
    assert.deepEqual(parseNvidiaSmiOutput("[N/A], 54.5\n"), { gpuUsagePct: null, temperatureC: 54.5 });
    assert.deepEqual(parseNvidiaSmiOutput(""), { gpuUsagePct: null, temperatureC: null });

    // macOS battery temperature (centi-Celsius)
    assert.equal(parseMacBatteryTemp(`"VirtualTemperature" = 3500\n"Temperature" = 3120\n`), 31.2);
    assert.equal(parseMacBatteryTemp("no temp"), null);

    // Linux thermal zone temperature (millidegrees & direct degrees)
    assert.equal(parseLinuxThermalTemp("54200\n"), 54.2);
    assert.equal(parseLinuxThermalTemp("61.5"), 61.5);
    assert.equal(parseLinuxThermalTemp("invalid"), null);

    // Thermal state classification
    assert.equal(classifyThermalState(45), "Nominal");
    assert.equal(classifyThermalState(68), "Warm");
    assert.equal(classifyThermalState(82), "Hot");
    assert.equal(classifyThermalState(91), "Critical");
    assert.equal(classifyThermalState(null), undefined);

    // Sparkline rendering
    assert.equal(renderSparkline([0, 50, 100], 5), "▁▁▁▅█");
    assert.equal(renderSparkline([10, 20, 30, 40, 50, 60], 3).length, 3);
    assert.equal(renderSparkline([], 4), "▁▁▁▁");

    // High usage warning helpers
    const normalVitals: SystemVitals = {
      cpuUsagePct: 48,
      gpuUsagePct: 62,
      temperatureC: 54.2,
      thermalState: "Nominal",
      cpuHistory: [40, 45, 48],
      gpuHistory: [55, 60, 62],
      sampledAt: Date.now(),
    };
    assert.deepEqual(getHighUsageWarnings(normalVitals), []);
    assert.equal(hasHighUsageWarning(normalVitals), false);

    const highCpuOnly: SystemVitals = { ...normalVitals, cpuUsagePct: 94, gpuUsagePct: 50 };
    assert.deepEqual(getHighUsageWarnings(highCpuOnly), ["CPU 94%"]);
    assert.equal(hasHighUsageWarning(highCpuOnly), true);

    const highBoth: SystemVitals = { ...normalVitals, cpuUsagePct: 94, gpuUsagePct: 92 };
    assert.deepEqual(getHighUsageWarnings(highBoth), ["CPU 94%", "GPU 92%"]);
    assert.equal(hasHighUsageWarning(highBoth), true);
  });

  it("renders inline sidebar System Vitals card and status modal for normal load and >=90% warning alert", () => {
    const theme = getTheme("localcode");

    // 1. Normal load
    const normalState = makeFixtureState();
    normalState.screen = "session";
    normalState.systemVitals = {
      cpuUsagePct: 42,
      gpuUsagePct: 65,
      temperatureC: 54.2,
      thermalState: "Nominal",
      cpuHistory: [30, 35, 38, 40, 44, 42],
      gpuHistory: [50, 55, 60, 62, 68, 65],
      sampledAt: Date.now(),
    };

    const sidebarBufNormal = new ScreenBuffer(140, 42, theme.background, theme.text);
    renderFrame(sidebarBufNormal, normalState, theme);
    const sidebarNormalText = sidebarBufNormal.toPlainLines().join("\n");
    assert.match(sidebarNormalText, /System Vitals/);
    assert.match(sidebarNormalText, /● LIVE/);
    assert.match(sidebarNormalText, /CPU/);
    assert.match(sidebarNormalText, /42%/);
    assert.match(sidebarNormalText, /GPU/);
    assert.match(sidebarNormalText, /65%/);
    assert.match(sidebarNormalText, /TEMP/);
    assert.match(sidebarNormalText, /54\.2°C/);
    assert.match(sidebarNormalText, /Nominal/);
    assert.equal(sidebarNormalText.includes("⚠ ALERT"), false);
    assert.equal(sidebarNormalText.includes("⚠ HIGH USAGE"), false);

    openModal(normalState, "status");
    const modalBufNormal = new ScreenBuffer(110, 36, theme.background, theme.text);
    renderFrame(modalBufNormal, normalState, theme);
    const modalNormalText = modalBufNormal.toPlainLines().join("\n");
    assert.match(modalNormalText, /SYSTEM VITALS/);
    assert.match(modalNormalText, /● LIVE/);
    assert.match(modalNormalText, /CPU Usage/);
    assert.match(modalNormalText, /GPU Usage/);
    assert.match(modalNormalText, /54\.2°C · Nominal/);
    assert.equal(modalNormalText.includes("⚠ WARNING:"), false);

    // 2. High usage (>=90% CPU and GPU) triggers warning alert
    const highState = makeFixtureState();
    highState.screen = "session";
    highState.systemVitals = {
      cpuUsagePct: 94,
      gpuUsagePct: 92,
      temperatureC: 89.5,
      thermalState: "Critical",
      cpuHistory: [70, 78, 84, 90, 92, 94],
      gpuHistory: [65, 74, 82, 88, 91, 92],
      sampledAt: Date.now(),
    };

    const sidebarBufHigh = new ScreenBuffer(140, 42, theme.background, theme.text);
    renderFrame(sidebarBufHigh, highState, theme);
    const sidebarHighText = sidebarBufHigh.toPlainLines().join("\n");
    assert.match(sidebarHighText, /System Vitals/);
    assert.match(sidebarHighText, /⚠ ALERT/);
    assert.match(sidebarHighText, /94%/);
    assert.match(sidebarHighText, /92%/);
    assert.match(sidebarHighText, /89\.5°C/);
    assert.match(sidebarHighText, /Critical/);
    assert.match(sidebarHighText, /⚠ HIGH USAGE: CPU 94% · GPU 92%/);

    openModal(highState, "status");
    const modalBufHigh = new ScreenBuffer(110, 36, theme.background, theme.text);
    renderFrame(modalBufHigh, highState, theme);
    const modalHighText = modalBufHigh.toPlainLines().join("\n");
    assert.match(modalHighText, /SYSTEM VITALS/);
    assert.match(modalHighText, /⚠ ALERT/);
    assert.match(modalHighText, /⚠ WARNING: High usage \(CPU 94% · GPU 92%\) — exceeds 90% threshold/);
  });

  it("renders clickable hamburger toggle buttons in header and sidebar", () => {
    const theme = getTheme("localcode");
    const state = makeFixtureState();
    state.screen = "session";

    // Docked sidebar open: single hamburger appears in sidebar top bar to close it
    const openBuf = new ScreenBuffer(140, 34, theme.background, theme.text);
    renderFrame(openBuf, state, theme);
    const openHitboxes = getSidebarToggleHitboxes();
    assert.equal(openHitboxes.length, 1);
    const openTopLines = openBuf.toPlainLines().slice(0, 3).join("\n");
    assert.match(openTopLines, /WORKSPACE/);
    assert.match(openTopLines, /☰/);

    // Sidebar hidden: hamburger remains in header to reopen it
    state.config.sidebar = "hide";
    const closedBuf = new ScreenBuffer(140, 34, theme.background, theme.text);
    renderFrame(closedBuf, state, theme);
    const closedHitboxes = getSidebarToggleHitboxes();
    assert.equal(closedHitboxes.length, 1);
    const closedTopLines = closedBuf.toPlainLines().slice(0, 3).join("\n");
    assert.match(closedTopLines, /☰/);
  });

  it("supports End / Ctrl+End scroll_bottom keybind and Jump to bottom mouse hitbox", () => {
    const baseCtx = {
      leaderPending: false,
      hasModal: false,
      hasPopover: false,
      hasPendingCard: false,
      composerEmpty: true,
      turnInFlight: false,
    };
    const endKey = {
      type: "key" as const,
      name: "end" as const,
      ctrl: false,
      alt: false,
      shift: false,
      raw: "\x1b[F",
    };
    assert.equal(resolveKeyAction(endKey, baseCtx).action, "scroll_bottom");
    assert.equal(
      resolveKeyAction(endKey, { ...baseCtx, composerEmpty: false }).consumed,
      false
    );
    assert.equal(
      resolveKeyAction({ ...endKey, ctrl: true }, { ...baseCtx, composerEmpty: false }).action,
      "scroll_bottom"
    );

    const theme = getTheme("localcode");
    const state = makeFixtureState();
    state.screen = "session";
    for (let i = 0; i < 15; i++) {
      state.entries.push({
        kind: "system",
        id: `sys_${i}`,
        text: `Line ${i}`,
        variant: "info",
        createdAt: "2026-12-27T00:00:00Z",
      });
    }
    state.stickyBottom = false;
    state.scrollOffset = 0;

    const buf = new ScreenBuffer(80, 10, theme.background, theme.text);
    renderTranscriptViewport(buf, { x: 0, y: 0, width: 80, height: 10 }, state, theme);
    const hit = getJumpToBottomHitbox();
    assert.ok(hit !== null, "Jump to bottom hitbox should be registered when scrolled up");
    assert.equal(hit.height, 1);

    state.stickyBottom = true;
    renderTranscriptViewport(buf, { x: 0, y: 0, width: 80, height: 10 }, state, theme);
    assert.equal(getJumpToBottomHitbox(), null);
  });

  it("extracts quoted file mentions, skips agent mentions, and clears image hitboxes on narrow composer", () => {
    const files = extractAttachedFiles(
      '@explore check @"my docs/spec.md" and @\'src/a b.ts\' and @README.md and @local-fast',
      ["explore", "local-fast"]
    );
    assert.deepEqual(files, ["my docs/spec.md", "src/a b.ts", "README.md"]);

    const theme = getTheme("localcode");
    const state = makeFixtureState();
    state.composer.attachedImages = ["/tmp/clipboard-123.png"];
    const buf = new ScreenBuffer(80, 12, theme.background, theme.text);
    renderComposer(buf, { x: 0, y: 0, width: 80, height: 8 }, state, theme);
    assert.equal(getComposerImageHitboxes().length, 1);

    // Narrow early-return must clear stale hitboxes
    renderComposer(buf, { x: 0, y: 0, width: 4, height: 2 }, state, theme);
    assert.equal(getComposerImageHitboxes().length, 0);
  });

  it("resets @ file popover selectedIndex on query change and hydrates tool outputs", () => {
    const state = makeFixtureState();
    state.composer.text = "@";
    state.composer.cursor = 1;
    updatePopoverFromComposer(state);
    assert.equal(state.popover?.kind, "file");
    state.popover!.selectedIndex = 2;

    state.composer.text = "@README";
    state.composer.cursor = 7;
    updatePopoverFromComposer(state);
    assert.equal(state.popover?.selectedIndex, 0);

    const hydrated = hydrateTranscriptFromSession(
      {
        ...state.session,
        messages: [
          {
            id: "m1",
            role: "assistant",
            content: "Running check",
            createdAt: "2026-12-27T00:00:00Z",
            toolCalls: [
              { id: "tc1", name: "run_command", args: { command: "echo hi" } },
              { id: "tc2", name: "read_file", args: { path: "missing.ts" } },
            ],
          },
          {
            id: "m2",
            role: "tool",
            toolCallId: "tc1",
            toolName: "run_command",
            content: "hi\n",
            createdAt: "2026-12-27T00:00:01Z",
          },
          {
            id: "m3",
            role: "tool",
            toolCallId: "tc2",
            toolName: "read_file",
            content: "Error: file not found",
            createdAt: "2026-12-27T00:00:02Z",
          },
        ],
      },
      state.models
    );

    assert.equal(hydrated.length, 1);
    assert.equal(hydrated[0]?.kind, "assistant");
    if (hydrated[0]?.kind === "assistant") {
      assert.equal(hydrated[0].tools[0]?.output, "hi\n");
      assert.equal(hydrated[0].tools[0]?.status, "done");
      assert.equal(hydrated[0].tools[1]?.output, "Error: file not found");
      assert.equal(hydrated[0].tools[1]?.status, "error");
    }
  });

  it("clamps help modal scrollOffset, shows updated expand hint & home tip, and validates TUI slash args", async () => {
    const theme = getTheme("localcode");
    const state = makeFixtureState();
    openModal(state, "help");
    state.modal!.scrollOffset = 999;

    const buf = new ScreenBuffer(100, 30, theme.background, theme.text);
    renderFrame(buf, state, theme);
    assert.ok(state.modal!.scrollOffset < 100, "help modal scrollOffset should be clamped");

    // Verify tool expand hint uses ctrl+x d
    const longOutput = Array.from({ length: 20 }, (_, i) => `out ${i}`).join("\n");
    const toolLines = renderToolRecordLines(
      {
        id: "t1",
        name: "run_command",
        args: { command: "ls" },
        status: "done",
        output: longOutput,
        startedAt: Date.now(),
      },
      80,
      theme,
      { showDetails: false, diffStyle: "auto", spinnerFrame: 0 }
    );
    const toolText = toolLines.map((l) => l.spans.map((s) => s.text).join("")).join("\n");
    assert.match(toolText, /ctrl\+x d to expand/);

    // Verify home tip text
    assert.ok(HOME_TIPS.includes("Press tab to cycle between primary local agents."));

    // Verify slash command argument validation produces warning toasts
    const dummyClient: LocalCodeClient = {
      request: async () => state.session as never,
      onEvent: () => () => {},
      close: async () => {},
    };
    const actions: string[] = [];
    const runAction = async (a: string) => {
      actions.push(a);
    };

    const prevTheme = state.config.theme;
    await handleSlashCommandInTui(parseSlashCommand("/themes nonexistent")!, dummyClient, state, runAction);
    assert.equal(state.config.theme, prevTheme);
    assert.equal(state.toasts.at(-1)?.variant, "warning");

    await handleSlashCommandInTui(parseSlashCommand("/agents nope")!, dummyClient, state, runAction);
    assert.equal(state.toasts.at(-1)?.variant, "warning");

    await handleSlashCommandInTui(parseSlashCommand("/mode bogus")!, dummyClient, state, runAction);
    assert.equal(state.toasts.at(-1)?.variant, "warning");

    await handleSlashCommandInTui(parseSlashCommand("/diff bogus")!, dummyClient, state, runAction);
    assert.equal(state.toasts.at(-1)?.variant, "warning");

    await handleSlashCommandInTui(parseSlashCommand("/thinking bogus")!, dummyClient, state, runAction);
    assert.equal(state.toasts.at(-1)?.variant, "warning");
    assert.deepEqual(actions, []);
  });

  it("registers clickable modal esc & popover esc hitboxes and clears them when closed", () => {
    const theme = getTheme("localcode");
    const state = makeFixtureState();
    const buf = new ScreenBuffer(100, 30, theme.background, theme.text);

    // Modal open -> hitboxes populated
    openModal(state, "command_palette");
    renderFrame(buf, state, theme);
    const modalBoxes = getModalHitboxes();
    assert.ok(modalBoxes, "modal hitboxes should be registered when modal is open");
    assert.ok(modalBoxes.escButton.width >= 3);
    assert.equal(modalBoxes.escButton.y, modalBoxes.frame.y);

    // Modal closed -> hitboxes cleared
    state.modal = null;
    renderFrame(buf, state, theme);
    assert.equal(getModalHitboxes(), null);

    // Command popover open -> esc hint hitbox populated
    state.screen = "session";
    state.composer.text = "/";
    state.composer.cursor = 1;
    updatePopoverFromComposer(state);
    renderFrame(buf, state, theme);
    const popBoxes = getPopoverHitboxes();
    assert.ok(popBoxes?.escHint, "popover esc hint hitbox should be registered");

    // Popover closed -> hitboxes cleared
    state.popover = null;
    renderFrame(buf, state, theme);
    assert.equal(getPopoverHitboxes(), null);
  });

  it("handles surrogate-pair emoji backspace/delete, expanded error hydration, and clears pending cards", () => {
    const state = makeFixtureState();
    state.composer.text = "a🚀b";
    state.composer.cursor = 3; // right after 🚀 (length 2 UTF-16)
    composerBackspace(state);
    assert.equal(state.composer.text, "ab");
    assert.equal(state.composer.cursor, 1);

    state.composer.text = "a🚀b";
    state.composer.cursor = 1; // right before 🚀
    composerDelete(state);
    assert.equal(state.composer.text, "ab");
    assert.equal(state.composer.cursor, 1);

    // Rejected edit diff should not inflate changedFileStats
    applyAgentEvent(state, {
      type: "tool.result",
      sessionId: state.session.id,
      turnId: "t1",
      toolCallId: "tc_rej",
      name: "edit_file",
      ok: false,
      output: "Edit rejected by user",
      durationMs: 10,
      diff: {
        id: "d_rej",
        path: "src/nope.ts",
        before: "",
        after: "x",
        unifiedDiff: "+x",
        addedLines: 5,
        removedLines: 2,
      },
    });
    assert.equal(state.changedFileStats["src/nope.ts"], undefined);

    // turn.end and error clear pendingApproval and pendingLoopPause
    state.pendingApproval = {
      approvalId: "ap1",
      tool: { id: "tc1", name: "run_command", args: { command: "ls" } },
      selectedOption: 0,
    };
    state.pendingLoopPause = {
      payload: { reason: "loop", errorSignature: "err", strikeCount: 3 },
      selectedOption: 0,
    };
    applyAgentEvent(state, {
      type: "turn.end",
      sessionId: state.session.id,
      turnId: "t1",
      durationMs: 100,
    });
    assert.equal(state.pendingApproval, null);
    assert.equal(state.pendingLoopPause, null);

    state.pendingApproval = {
      approvalId: "ap2",
      tool: { id: "tc2", name: "run_command", args: { command: "ls" } },
      selectedOption: 0,
    };
    state.pendingLoopPause = {
      payload: { reason: "loop", errorSignature: "err", strikeCount: 3 },
      selectedOption: 0,
    };
    applyAgentEvent(state, {
      type: "error",
      sessionId: state.session.id,
      message: "boom",
    });
    assert.equal(state.pendingApproval, null);
    assert.equal(state.pendingLoopPause, null);

    // Expanded hydration failure prefixes
    const failureOutputs = [
      "Exit code 1: failed",
      "Command timed out after 30s",
      "Command aborted by user",
      "Read rejected by user",
      "Edit rejected by user",
      "Search rejected by user",
      "Approval required for tool",
      "Agent explore is read-only",
      "Agent foo is not permitted to edit",
      "[Skipped: turn aborted]",
    ];
    const hydrated = hydrateTranscriptFromSession(
      {
        ...state.session,
        messages: [
          {
            id: "a1",
            role: "assistant",
            content: "ops",
            createdAt: "2026-12-27T00:00:00Z",
            toolCalls: failureOutputs.map((_, i) => ({
              id: `tc_${i}`,
              name: "run_command",
              args: {},
            })),
          },
          ...failureOutputs.map((content, i) => ({
            id: `t_${i}`,
            role: "tool" as const,
            toolCallId: `tc_${i}`,
            toolName: "run_command",
            content,
            createdAt: "2026-12-27T00:00:01Z",
          })),
        ],
      },
      state.models
    );
    if (hydrated[0]?.kind === "assistant") {
      for (let i = 0; i < failureOutputs.length; i++) {
        assert.equal(
          hydrated[0].tools[i]?.status,
          "error",
          `Expected error status for: ${failureOutputs[i]}`
        );
      }
    } else {
      assert.fail("Expected assistant entry");
    }
  });

  it("preserves --- and +++ lines inside unified diff hunks", () => {
    const theme = getTheme("localcode");
    const diff: ProposedDiff = {
      id: "d-hunk",
      path: "doc.md",
      before: "--- old frontmatter\n",
      after: "+++ new frontmatter\n",
      unifiedDiff: [
        "--- a/doc.md",
        "+++ b/doc.md",
        "@@ -1,1 +1,1 @@",
        "--- old frontmatter",
        "+++ new frontmatter",
      ].join("\n"),
      addedLines: 1,
      removedLines: 1,
    };
    const rendered = renderDiffLines(diff, 80, theme, "unified");
    const text = rendered.map((l) => l.spans.map((s) => s.text).join("")).join("\n");
    assert.match(text, /-- old frontmatter/);
    assert.match(text, /\+\+ new frontmatter/);
  });

  it("parses xterm modifyOtherKeys backspace, updates model_picker footer, clamps modal/home, hides drawer on wide, and hides offscreen popover escHint", () => {
    // xterm modifyOtherKeys backspace (127 and 8)
    const bs127 = parseInputSequence("\x1b[27;5;127~");
    assert.equal(bs127.length, 1);
    assert.equal(bs127[0]?.type, "key");
    if (bs127[0]?.type === "key") {
      assert.equal(bs127[0].name, "backspace");
      assert.equal(bs127[0].ctrl, true);
    }
    const bs8 = parseInputSequence("\x1b[27;2;8~");
    assert.equal(bs8.length, 1);
    if (bs8[0]?.type === "key") {
      assert.equal(bs8[0].name, "backspace");
      assert.equal(bs8[0].shift, true);
    }

    // model_picker footer hint includes F2 cycle and Esc close
    const theme = getTheme("localcode");
    const state = makeFixtureState();
    state.screen = "session";
    openModal(state, "model_picker");
    const mpBuf = new ScreenBuffer(90, 24, theme.background, theme.text);
    renderFrame(mpBuf, state, theme);
    assert.match(mpBuf.toPlainLines().join("\n"), /Enter switch · f favorite · F2 cycle · Esc close/);

    // renderModal clamps width/height on tiny buffer (26x10)
    const tinyBuf = new ScreenBuffer(26, 10, theme.background, theme.text);
    renderFrame(tinyBuf, state, theme);
    const tinyBoxes = getModalHitboxes();
    assert.ok(tinyBoxes);
    assert.ok(tinyBoxes.frame.width <= 26);
    assert.ok(tinyBoxes.frame.height <= 10);

    // Drawer does not render in wide mode even if sidebarDrawerOpen is true
    state.modal = null;
    state.config.sidebar = "hide";
    state.sidebarDrawerOpen = true;
    const wideBuf = new ScreenBuffer(130, 30, theme.background, theme.text);
    renderFrame(wideBuf, state, theme);
    assert.equal(wideBuf.toPlainLines().join("\n").includes("WORKSPACE"), false);

    // Popover escHint omitted when footer width is too narrow for "esc"
    const narrowPopBuf = new ScreenBuffer(52, 24, theme.background, theme.text);
    state.sidebarDrawerOpen = false;
    state.composer.text = "/";
    state.composer.cursor = 1;
    updatePopoverFromComposer(state);
    renderFrame(narrowPopBuf, state, theme);
    const popBoxes = getPopoverHitboxes();
    assert.ok(popBoxes);
    assert.equal(popBoxes.escHint, undefined);

    // Home layout avoids wordmark/footer overlap on short terminal (height 13)
    const homeState = makeFixtureState();
    const shortHomeBuf = new ScreenBuffer(80, 13, theme.background, theme.text);
    const homeRes = renderFrame(shortHomeBuf, homeState, theme);
    assert.ok(homeRes.composerRect.y >= 3);
    assert.ok(homeRes.composerRect.y + homeRes.composerRect.height <= 12);
  });
});
