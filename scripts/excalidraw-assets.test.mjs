import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareExcalidrawAssets } from "../packages/views/scripts/excalidraw-assets.mjs";

test("packages local fonts including CJK for both frontend public directories", () => {
  const root = mkdtempSync(join(tmpdir(), "multica-fonts-"));
  try {
    for (const app of ["web", "desktop"]) {
      const target = join(root, app);
      prepareExcalidrawAssets(target);
      assert.match(readFileSync(join(target, "excalidraw/licenses/Excalidraw-MIT.txt"), "utf8"), /MIT License/);
      for (const family of ["Excalifont", "Xiaolai", "Assistant"]) {
        const directory = join(target, "excalidraw/fonts", family);
        const fonts = readdirSync(directory).filter((file) => file.endsWith(".woff2"));
        assert.ok(fonts.length > 0, family);
        assert.equal(readFileSync(join(directory, fonts[0])).subarray(0, 4).toString(), "wOF2");
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
