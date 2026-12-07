import { cpSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function prepareExcalidrawAssets(publicDirectory) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const require = createRequire(resolve(root, "packages/views/package.json"));
  const fonts = resolve(dirname(require.resolve("@excalidraw/excalidraw")), "fonts");
  const destination = resolve(publicDirectory, "excalidraw/fonts");
  mkdirSync(destination, { recursive: true });
  cpSync(fonts, destination, { recursive: true });
  cpSync(resolve(root, "packages/views/documents/excalidraw-licenses"), resolve(publicDirectory, "excalidraw/licenses"), { recursive: true });
}
