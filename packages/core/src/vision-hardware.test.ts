import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { LocalCodeEngine } from "./engine.js";
import { recommendModelsForSystem } from "./hardware.js";
import {
  MAX_IMAGE_BYTES,
  isImagePath,
  loadImageAttachment,
  unescapeShellPath,
} from "./images.js";
import { listModels } from "./models.js";
import type { ChatMessage, SystemHardwareProfile, SystemRecommendationReport } from "./protocol.js";
import { toAnthropicMessages, toOllamaMessages, toOpenAIMessages } from "./providers.js";

// Minimal valid 1x1 transparent PNG
const TINY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64"
);

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeAppleSiliconProfile(totalMemoryGb: number): SystemHardwareProfile {
  return {
    platform: "darwin",
    arch: "arm64",
    cpuModel: `Apple M3 (${totalMemoryGb}GB)`,
    cpuCores: 12,
    totalMemoryGb,
    freeMemoryGb: Number((totalMemoryGb * 0.6).toFixed(1)),
    isAppleSilicon: true,
    gpuName: `Apple M3 (${totalMemoryGb}GB) Unified GPU`,
    gpuMemoryGb: totalMemoryGb,
    usableGpuBudgetGb: Number((totalMemoryGb * 0.75).toFixed(1)),
  };
}

describe("Multimodal Image Attachments", () => {
  it("unescapes macOS Terminal drag-and-drop paths, quotes, and tilde", () => {
    assert.equal(
      unescapeShellPath("/Users/foo/Desktop/Screenshot\\ 2026-01-01\\ at\\ 1.23.45\\ PM.png"),
      "/Users/foo/Desktop/Screenshot 2026-01-01 at 1.23.45 PM.png"
    );
    assert.equal(unescapeShellPath("'/tmp/my shot.jpg'"), "/tmp/my shot.jpg");
    assert.equal(
      unescapeShellPath("~/Desktop/capture.webp"),
      path.join(os.homedir(), "Desktop/capture.webp")
    );
    assert.equal(isImagePath("/tmp/Screenshot\\ 1.png"), true);
    assert.equal(isImagePath("/tmp/notes.txt"), false);
  });

  it("loads a valid PNG and shell-escaped path with spaces", () => {
    const dir = makeTmpDir("localcode-img-");
    try {
      const fileName = "Screenshot 2026-01-01 at 1.23.45 PM.png";
      const filePath = path.join(dir, fileName);
      fs.writeFileSync(filePath, TINY_PNG_BYTES);

      // Relative path
      const relLoaded = loadImageAttachment(dir, fileName);
      assert.equal(relLoaded.name, fileName);
      assert.equal(relLoaded.mimeType, "image/png");
      assert.equal(relLoaded.sizeBytes, TINY_PNG_BYTES.length);
      assert.equal(relLoaded.base64, TINY_PNG_BYTES.toString("base64"));

      // Shell-escaped absolute path with spaces
      const escapedAbs = filePath.replace(/ /g, "\\ ");
      const absLoaded = loadImageAttachment(dir, escapedAbs);
      assert.equal(absLoaded.name, fileName);
      assert.equal(absLoaded.mimeType, "image/png");
      assert.equal(absLoaded.base64, TINY_PNG_BYTES.toString("base64"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects non-image files, oversized images, sensitive paths, and null bytes", () => {
    const dir = makeTmpDir("localcode-img-err-");
    try {
      const txtPath = path.join(dir, "readme.txt");
      fs.writeFileSync(txtPath, "hello plain text", "utf8");
      assert.throws(() => loadImageAttachment(dir, txtPath), /Unsupported image format/);

      const envPath = path.join(dir, ".env");
      fs.writeFileSync(envPath, "SECRET=123", "utf8");
      assert.throws(() => loadImageAttachment(dir, envPath), /Security Layer 1/);

      assert.throws(() => loadImageAttachment(dir, "bad\0path.png"), /null byte/i);

      const bigPath = path.join(dir, "huge.png");
      const bigBuf = Buffer.alloc(MAX_IMAGE_BYTES + 1);
      TINY_PNG_BYTES.copy(bigBuf, 0);
      fs.writeFileSync(bigPath, bigBuf);
      assert.throws(() => loadImageAttachment(dir, bigPath), /exceeds maximum size/);

      // Reject spoofed .png extension with non-image magic bytes
      const fakePngPath = path.join(dir, "fake.png");
      fs.writeFileSync(fakePngPath, "not actually a png file", "utf8");
      assert.throws(() => loadImageAttachment(dir, fakePngPath), /Unsupported image format/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Provider Multimodal Message Formatting", () => {
  const sampleMessages: ChatMessage[] = [
    {
      id: "m1",
      role: "user",
      content: "What is wrong with this layout?",
      createdAt: new Date().toISOString(),
      images: [
        {
          path: "/tmp/ui.png",
          name: "ui.png",
          mimeType: "image/png",
          base64: TINY_PNG_BYTES.toString("base64"),
          sizeBytes: TINY_PNG_BYTES.length,
        },
        {
          path: "/tmp/stripped.png",
          name: "stripped.png",
          mimeType: "image/png",
          base64: "",
          sizeBytes: 100,
        },
      ],
    },
  ];

  it("formats Ollama messages with base64 images array (skipping empty base64)", () => {
    const ollamaMsgs = toOllamaMessages("sys", sampleMessages);
    assert.equal(ollamaMsgs.length, 2);
    const userMsg = ollamaMsgs[1];
    assert.equal(userMsg.role, "user");
    assert.equal(userMsg.content, "What is wrong with this layout?");
    assert.deepEqual(userMsg.images, [TINY_PNG_BYTES.toString("base64")]);
  });

  it("formats OpenAI-compat messages with multimodal content parts", () => {
    const openAiMsgs = toOpenAIMessages("sys", sampleMessages);
    assert.equal(openAiMsgs.length, 2);
    const userMsg = openAiMsgs[1];
    assert.equal(userMsg.role, "user");
    assert.ok(Array.isArray(userMsg.content));
    const parts = userMsg.content as Array<Record<string, unknown>>;
    assert.equal(parts.length, 2);
    assert.deepEqual(parts[0], { type: "text", text: "What is wrong with this layout?" });
    assert.deepEqual(parts[1], {
      type: "image_url",
      image_url: { url: `data:image/png;base64,${TINY_PNG_BYTES.toString("base64")}` },
    });
  });

  it("merges consecutive Anthropic tool results and rejects image/bmp", () => {
    const msgs: ChatMessage[] = [
      { id: "u1", role: "user", content: "Check files", createdAt: new Date().toISOString() },
      {
        id: "a1",
        role: "assistant",
        content: "",
        createdAt: new Date().toISOString(),
        toolCalls: [
          { id: "tc1", name: "read_file", args: { path: "a.ts" } },
          { id: "tc2", name: "read_file", args: { path: "b.ts" } },
        ],
      },
      { id: "t1", role: "tool", content: "a", toolCallId: "tc1", toolName: "read_file", createdAt: new Date().toISOString() },
      { id: "t2", role: "tool", content: "b", toolCallId: "tc2", toolName: "read_file", createdAt: new Date().toISOString() },
    ];
    const anth = toAnthropicMessages(msgs);
    assert.equal(anth.length, 3);
    assert.equal(anth[2].role, "user");
    assert.ok(Array.isArray(anth[2].content));
    assert.equal((anth[2].content as unknown[]).length, 2);

    const bmpMsgs: ChatMessage[] = [
      {
        id: "u2",
        role: "user",
        content: "See bmp",
        createdAt: new Date().toISOString(),
        images: [
          { path: "/tmp/a.bmp", name: "a.bmp", mimeType: "image/bmp", base64: "Qk0=", sizeBytes: 2 },
        ],
      },
    ];
    assert.throws(() => toAnthropicMessages(bmpMsgs), /image\/bmp/i);
  });
});

describe("Hardware-Aware Model Recommendation", () => {
  it("recommends appropriate models across 8GB / 16GB / 36GB / 64GB Apple Silicon profiles", () => {
    // 8 GB Apple Silicon -> 6.0 GB usable GPU budget (2.5 GB orchestrator fast model is ideal fit)
    const r8 = recommendModelsForSystem(makeAppleSiliconProfile(8));
    assert.equal(r8.bestPrimaryId, "orchestrator/qwen2.5-3b-fast");
    assert.equal(
      listModels().find((m) => m.id === "lmstudio/local")?.supportsVision,
      false
    );
    assert.equal(
      r8.recommendations.find((r) => r.model.id === "ollama/qwen3-coder:30b")?.fit,
      "too-large"
    );
    assert.equal(
      r8.recommendations.find((r) => r.model.id === "ollama/qwen3.5:9b-mlx")?.fit,
      "tight"
    );
    // Vision picks a small local vision model if it fits, or cloud
    assert.ok(
      r8.bestVisionId === "ollama/minicpm-v:8b" || r8.bestVisionId === "9router/auto-coding"
    );

    // 16 GB Apple Silicon -> 12.0 GB usable GPU budget
    const r16 = recommendModelsForSystem(makeAppleSiliconProfile(16));
    assert.equal(r16.bestPrimaryId, "ollama/qwen3.5:9b-mlx");
    assert.equal(r16.bestFastId, "ollama/qwen3.5:9b-mlx");
    assert.equal(
      r16.recommendations.find((r) => r.model.id === r16.bestVisionId)?.model.supportsVision,
      true
    );
    assert.equal(
      r16.recommendations.find((r) => r.model.id === r16.bestVisionId)?.model.tier,
      "local-vision"
    );
    assert.equal(
      r16.recommendations.find((r) => r.model.id === "ollama/qwen3.5:9b-mlx")?.fit,
      "ideal"
    );
    assert.equal(
      r16.recommendations.find((r) => r.model.id === "ollama/qwen3-coder:30b")?.fit,
      "too-large"
    );

    // 36 GB Apple Silicon -> 27.0 GB usable GPU budget
    const r36 = recommendModelsForSystem(makeAppleSiliconProfile(36));
    assert.equal(
      r36.recommendations.find((r) => r.model.id === "ollama/devstral-small-2")?.fit,
      "ideal"
    );
    assert.equal(
      r36.recommendations.find((r) => r.model.id === "ollama/qwen3-coder:30b")?.fit,
      "good"
    );
    assert.equal(r36.bestFastId, "ollama/qwen3.5:9b-mlx");

    // 64 GB Apple Silicon -> 48.0 GB usable GPU budget
    const r64 = recommendModelsForSystem(makeAppleSiliconProfile(64));
    assert.equal(
      r64.recommendations.find((r) => r.model.id === "ollama/qwen3-coder-64k")?.fit,
      "ideal"
    );
    assert.equal(r64.bestPrimaryId, "ollama/qwen3-coder-64k");
    assert.equal(r64.bestHeavyId, "ollama/qwen3-coder-64k");
    assert.equal(r64.recommendations.find((r) => r.model.id === r64.bestPrimaryId)?.isBestPrimary, true);
    assert.equal(r64.recommendations.find((r) => r.model.id === r64.bestVisionId)?.isBestVision, true);
    assert.ok(r64.summary.includes("64 GB RAM"));
  });

  it("recommends cloud primary when local GPU budget is under 6 GB", () => {
    const lowMem: SystemHardwareProfile = {
      platform: "linux",
      arch: "x64",
      cpuModel: "Intel Core i5",
      cpuCores: 4,
      totalMemoryGb: 8,
      freeMemoryGb: 3,
      isAppleSilicon: false,
      usableGpuBudgetGb: 4,
    };
    const report = recommendModelsForSystem(lowMem);
    assert.equal(report.bestPrimaryId, "9router/auto-coding");
    assert.equal(
      report.recommendations.find((r) => r.model.id === "9router/auto-coding")?.score,
      88
    );
  });
});

describe("LocalCodeEngine Vision & Hardware Integration", () => {
  it("handles system.recommend and chat.send with attachedImages (and strips base64 on disk)", async () => {
    const workDir = makeTmpDir("localcode-eng-work-");
    const dataDir = makeTmpDir("localcode-eng-data-");
    try {
      const screenshotPath = path.join(workDir, "bug screenshot.png");
      fs.writeFileSync(screenshotPath, TINY_PNG_BYTES);

      let capturedMessages: ChatMessage[] = [];
      const engine = new LocalCodeEngine({
        dataDir,
        provider: async (req) => {
          capturedMessages = req.messages;
          return { content: "I see the 1x1 PNG screenshot.", toolCalls: [] };
        },
      });

      // 1. system.recommend
      const recRes = await engine.handleRequest({ id: "req-1", method: "system.recommend" });
      assert.equal(recRes.ok, true);
      const report = recRes.result as SystemRecommendationReport;
      assert.ok(report.hardware.cpuCores >= 1);
      assert.ok(report.recommendations.length > 0);
      assert.ok(report.bestPrimaryId.length > 0);

      // 2. Create session & send chat with attached image and empty text
      const createRes = await engine.handleRequest({
        id: "req-2",
        method: "sessions.create",
        params: { cwd: workDir },
      });
      assert.equal(createRes.ok, true);
      const sessionId = (createRes.result as { id: string }).id;

      const chatRes = await engine.handleRequest({
        id: "req-3",
        method: "chat.send",
        params: {
          sessionId,
          text: "",
          attachedImages: [screenshotPath],
        },
      });
      assert.equal(chatRes.ok, true);

      // Provider received full base64 image + default prompt text
      const userMsgSent = capturedMessages.find((m) => m.role === "user");
      assert.ok(userMsgSent);
      assert.equal(userMsgSent.content, "Analyze the attached screenshot(s).");
      assert.equal(userMsgSent.images?.length, 1);
      assert.equal(userMsgSent.images?.[0].mimeType, "image/png");
      assert.equal(userMsgSent.images?.[0].base64, TINY_PNG_BYTES.toString("base64"));

      // Saved session JSON on disk has base64 stripped
      const sessionJsonPath = path.join(dataDir, `${sessionId}.json`);
      const persisted = JSON.parse(fs.readFileSync(sessionJsonPath, "utf8")) as {
        messages: ChatMessage[];
      };
      const persistedUserMsg = persisted.messages.find((m) => m.role === "user");
      assert.equal(persistedUserMsg?.images?.length, 1);
      assert.equal(persistedUserMsg?.images?.[0].base64, "");
      assert.equal(persistedUserMsg?.images?.[0].name, "bug screenshot.png");
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
