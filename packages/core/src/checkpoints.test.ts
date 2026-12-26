import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { CheckpointManager } from "./checkpoints.js";

describe("CheckpointManager", () => {
  it("snapshots and restores modified and newly created files outside git", () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "localcode-cp-"));
    const manager = new CheckpointManager();
    const existingFile = path.join(cwd, "hello.txt");
    const newFile = path.join(cwd, "nested/created.txt");

    fs.writeFileSync(existingFile, "v1", "utf8");

    const cp1 = manager.createCheckpoint("sess-1", cwd, "Before edit hello.txt", ["hello.txt"]);
    fs.writeFileSync(existingFile, "v2", "utf8");

    const cp2 = manager.createCheckpoint("sess-1", cwd, "Before create nested/created.txt", [
      "nested/created.txt",
    ]);
    fs.mkdirSync(path.dirname(newFile), { recursive: true });
    fs.writeFileSync(newFile, "brand new", "utf8");

    // Undo cp2: removes newly created file, leaves hello.txt at v2
    const undo2 = manager.undoCheckpoint("sess-1", cp2.id);
    assert.ok(undo2);
    assert.equal(fs.existsSync(newFile), false);
    assert.equal(fs.readFileSync(existingFile, "utf8"), "v2");

    // Undo cp1: restores hello.txt to v1
    const undo1 = manager.undoCheckpoint("sess-1", cp1.id);
    assert.ok(undo1);
    assert.equal(fs.readFileSync(existingFile, "utf8"), "v1");
    assert.equal(undo1.remainingCheckpoints.length, 0);

    fs.rmSync(cwd, { recursive: true, force: true });
  });
});
