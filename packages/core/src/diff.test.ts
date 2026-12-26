import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeUnifiedDiff } from "./diff.js";

describe("computeUnifiedDiff", () => {
  it("returns empty diff for identical content", () => {
    const diff = computeUnifiedDiff("src/app.ts", "const a = 1;\n", "const a = 1;\n");
    assert.equal(diff.addedLines, 0);
    assert.equal(diff.removedLines, 0);
    assert.equal(diff.unifiedDiff, "");
  });

  it("computes added and removed line counts and unified hunks", () => {
    const before = ["line1", "line2", "line3", "line4", "line5"].join("\n") + "\n";
    const after = ["line1", "line2", "line3_mod", "line4", "line5", "line6"].join("\n") + "\n";

    const diff = computeUnifiedDiff("src/file.ts", before, after);
    assert.equal(diff.path, "src/file.ts");
    assert.equal(diff.addedLines, 2);
    assert.equal(diff.removedLines, 1);
    assert.match(diff.unifiedDiff, /^--- a\/src\/file\.ts/m);
    assert.match(diff.unifiedDiff, /^\+\+\+ b\/src\/file\.ts/m);
    assert.match(diff.unifiedDiff, /^-line3$/m);
    assert.match(diff.unifiedDiff, /^\+line3_mod$/m);
    assert.match(diff.unifiedDiff, /^\+line6$/m);
  });

  it("handles brand new file creation", () => {
    const diff = computeUnifiedDiff("new.ts", "", "export const x = 42;\nexport const y = 7;\n");
    assert.equal(diff.addedLines, 2);
    assert.equal(diff.removedLines, 0);
    assert.match(diff.unifiedDiff, /^\+export const x = 42;$/m);
    assert.match(diff.unifiedDiff, /^\+export const y = 7;$/m);
  });
});
