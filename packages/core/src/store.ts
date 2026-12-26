import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionState, SessionSummary } from "./protocol.js";

export function toSessionSummary(session: SessionState): SessionSummary {
  return {
    id: session.id,
    title: session.title,
    cwd: session.cwd,
    modelId: session.modelId,
    mode: session.mode,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.length,
  };
}

export class SessionStore {
  readonly dataDir: string;

  constructor(dataDir?: string) {
    this.dataDir = dataDir ?? path.join(os.homedir(), ".localcode", "sessions");
  }

  private ensureDir(): void {
    fs.mkdirSync(this.dataDir, { recursive: true });
  }

  private filePath(sessionId: string): string {
    const safeId = sessionId.replace(/[^A-Za-z0-9_-]/g, "_");
    return path.join(this.dataDir, `${safeId}.json`);
  }

  save(session: SessionState): void {
    this.ensureDir();
    const target = this.filePath(session.id);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(session, null, 2), "utf8");
    fs.renameSync(tmp, target);
  }

  get(sessionId: string): SessionState | undefined {
    const target = this.filePath(sessionId);
    if (!fs.existsSync(target)) return undefined;
    try {
      const raw = fs.readFileSync(target, "utf8");
      return JSON.parse(raw) as SessionState;
    } catch {
      return undefined;
    }
  }

  list(cwd?: string): SessionSummary[] {
    if (!fs.existsSync(this.dataDir)) return [];
    const normalizedCwd = cwd ? path.resolve(cwd) : undefined;
    const summaries: SessionSummary[] = [];

    for (const file of fs.readdirSync(this.dataDir)) {
      if (!file.endsWith(".json")) continue;
      try {
        const raw = fs.readFileSync(path.join(this.dataDir, file), "utf8");
        const session = JSON.parse(raw) as SessionState;
        if (normalizedCwd && path.resolve(session.cwd) !== normalizedCwd) {
          continue;
        }
        summaries.push(toSessionSummary(session));
      } catch {
        // Ignore corrupted or partial files
      }
    }

    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return summaries;
  }

  delete(sessionId: string): boolean {
    const target = this.filePath(sessionId);
    if (!fs.existsSync(target)) return false;
    fs.unlinkSync(target);
    return true;
  }
}
