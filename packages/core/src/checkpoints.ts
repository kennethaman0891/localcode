import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Checkpoint } from "./protocol.js";
import { resolveSafePathStrict } from "./security.js";

export interface UndoResult {
  checkpoint: Checkpoint;
  restoredFiles: string[];
  remainingCheckpoints: Checkpoint[];
}

export function detectGitHead(cwd: string): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    });
    const ref = out.toString("utf8").trim();
    return ref.length > 0 ? ref : undefined;
  } catch {
    return undefined;
  }
}

export function isGitRepository(cwd: string): boolean {
  try {
    const out = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    });
    return out.toString("utf8").trim() === "true";
  } catch {
    return false;
  }
}

export class CheckpointManager {
  private readonly sessionCheckpoints = new Map<string, Checkpoint[]>();
  private readonly sessionCwds = new Map<string, string>();

  registerSession(sessionId: string, cwd: string, checkpoints?: Checkpoint[]): void {
    this.sessionCwds.set(sessionId, cwd);
    if (checkpoints) {
      this.sessionCheckpoints.set(sessionId, [...checkpoints]);
    } else if (!this.sessionCheckpoints.has(sessionId)) {
      this.sessionCheckpoints.set(sessionId, []);
    }
  }

  listCheckpoints(sessionId: string): Checkpoint[] {
    return [...(this.sessionCheckpoints.get(sessionId) ?? [])];
  }

  createCheckpoint(
    sessionId: string,
    cwd: string,
    label: string,
    filePaths: string[]
  ): Checkpoint {
    this.sessionCwds.set(sessionId, cwd);
    const filesSnapshot: Record<string, string | null> = {};

    for (const rawPath of filePaths) {
      const absPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
      const relKey = path.relative(cwd, absPath) || path.basename(absPath);
      if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
        filesSnapshot[relKey] = fs.readFileSync(absPath, "utf8");
      } else {
        filesSnapshot[relKey] = null;
      }
    }

    const checkpoint: Checkpoint = {
      id: randomUUID(),
      label,
      createdAt: new Date().toISOString(),
      gitRef: detectGitHead(cwd),
      filesSnapshot,
    };

    const list = this.sessionCheckpoints.get(sessionId) ?? [];
    list.push(checkpoint);
    this.sessionCheckpoints.set(sessionId, list);
    return checkpoint;
  }

  undoCheckpoint(
    sessionId: string,
    checkpointId?: string,
    cwdOverride?: string,
    externalCheckpoints?: Checkpoint[]
  ): UndoResult | null {
    const cwd = cwdOverride ?? this.sessionCwds.get(sessionId);
    if (!cwd) return null;

    const list = externalCheckpoints
      ? [...externalCheckpoints]
      : [...(this.sessionCheckpoints.get(sessionId) ?? [])];

    if (list.length === 0) return null;

    const targetIdx = checkpointId
      ? list.findIndex((cp) => cp.id === checkpointId)
      : list.length - 1;

    if (targetIdx < 0) return null;

    const target = list[targetIdx];
    const toRollback = list.slice(targetIdx).reverse();
    const restoredSet = new Set<string>();

    for (const cp of toRollback) {
      const snapshot = cp.filesSnapshot ?? {};
      for (const [relPath, content] of Object.entries(snapshot)) {
        const { absPath, relPath: safeRelPath } = resolveSafePathStrict(cwd, relPath, {
          allowSensitive: false,
        });
        if (content === null) {
          if (fs.existsSync(absPath)) {
            fs.unlinkSync(absPath);
          }
        } else {
          fs.mkdirSync(path.dirname(absPath), { recursive: true });
          fs.writeFileSync(absPath, content, "utf8");
        }
        restoredSet.add(safeRelPath);
      }
    }

    const remainingCheckpoints = list.slice(0, targetIdx);
    this.sessionCheckpoints.set(sessionId, remainingCheckpoints);

    return {
      checkpoint: target,
      restoredFiles: [...restoredSet],
      remainingCheckpoints,
    };
  }

  clearSession(sessionId: string): void {
    this.sessionCheckpoints.delete(sessionId);
    this.sessionCwds.delete(sessionId);
  }
}
