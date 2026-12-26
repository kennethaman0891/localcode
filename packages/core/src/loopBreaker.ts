import { ESCALATION_MODEL_ID } from "./models.js";
import type { LoopPausePayload } from "./protocol.js";

interface SessionLoopState {
  lastSignature: string | null;
  strikeCount: number;
}

/**
 * Produces a stable error signature by normalizing volatile numbers, paths,
 * timestamps, and whitespace so consecutive similar failures match reliably.
 */
export function normalizeErrorSignature(toolName: string, output: string): string {
  const firstLines = output
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, 4)
    .join(" | ");

  const normalized = firstLines
    .toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b/g, "<ts>")
    .replace(/0x[0-9a-f]+/g, "<hex>")
    .replace(/:\d+:\d+/g, ":<line>:<col>")
    .replace(/\bline \d+\b/g, "line <n>")
    .replace(/\b\d+ms\b/g, "<ms>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);

  return `${toolName}:${normalized || "unknown_error"}`;
}

export class LoopBreaker {
  private readonly states = new Map<string, SessionLoopState>();
  private readonly strikeThreshold: number;
  private readonly escalationModelId: string;

  constructor(options?: { strikeThreshold?: number; escalationModelId?: string }) {
    this.strikeThreshold = options?.strikeThreshold ?? 2;
    this.escalationModelId = options?.escalationModelId ?? ESCALATION_MODEL_ID;
  }

  recordToolResult(
    sessionId: string,
    toolName: string,
    ok: boolean,
    output: string,
    lastCheckpointId?: string
  ): LoopPausePayload | null {
    if (ok) {
      this.reset(sessionId);
      return null;
    }

    const signature = normalizeErrorSignature(toolName, output);
    const prev = this.states.get(sessionId);
    const strikeCount = prev && prev.lastSignature === signature ? prev.strikeCount + 1 : 1;

    this.states.set(sessionId, {
      lastSignature: signature,
      strikeCount,
    });

    if (strikeCount >= this.strikeThreshold) {
      return {
        reason: `Tool "${toolName}" failed ${strikeCount} times in a row with the same error.`,
        errorSignature: signature,
        strikeCount,
        suggestedEscalationModelId: this.escalationModelId,
        lastCheckpointId,
      };
    }

    return null;
  }

  getState(sessionId: string): Readonly<SessionLoopState> {
    return this.states.get(sessionId) ?? { lastSignature: null, strikeCount: 0 };
  }

  reset(sessionId: string): void {
    this.states.delete(sessionId);
  }
}
