import { cp, mkdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { patchMermaidReset } from "./patch-mermaid-reset.mjs";

// Export the locked parser dependency closure, retaining every package's license.
// Never resolve new versions or copy the application's credentials/build output.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const destination = resolve(process.argv[2]);
await mkdir(destination, { recursive: false });
const packages = new Map();
const inventory = [];
async function locate(name, from) {
  const require = createRequire(join(from, "package.json"));
  for (const search of require.resolve.paths(`${name}/package.json`) ?? []) {
    const candidate = join(search, name);
    try { await stat(join(candidate, "package.json")); return await realpath(candidate); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  throw new Error(`Missing locked runtime dependency: ${name}`);
}
async function link(name, target, parent) {
  const path = join(parent, "node_modules", name);
  await mkdir(dirname(path), { recursive: true });
  await symlink(relative(dirname(path), target), path);
}
async function copyPackage(source) {
  if (packages.has(source)) return packages.get(source);
  const target = join(destination, "dependencies", String(packages.size));
  packages.set(source, target);
  const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  inventory.push({ name: manifest.name, version: manifest.version, license: manifest.license ?? null });
  await cp(source, target, { recursive: true, filter: (path) => path === source || !path.slice(source.length + 1).split("/").includes("node_modules") });
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    await link(name, await copyPackage(await locate(name, source)), target);
  }
  return target;
}
const roots = ["mermaid", "jsdom", "@mermaid-js/parser"];
for (const name of roots) {
  await link(name, await copyPackage(await locate(name, join(root, "packages/views"))), destination);
}
const resetPatches = await patchMermaidReset(
  packages.get(await locate("mermaid", join(root, "packages/views"))),
  packages.get(await locate("@mermaid-js/parser", join(root, "packages/views"))),
);
await writeFile(join(destination, "runtime-reset-patches.json"), JSON.stringify(resetPatches, null, 2) + "\n");
// Preserve pnpm's shared resolution for upstream packages importing a transitive
// dependency (Langium imports vscode-languageserver-protocol directly). Only copy
// packages already in the locked closure; per-package declared links take priority.
const parserSource = await locate("mermaid", join(root, "packages/views"));
for (const name of new Set(inventory.map((item) => item.name))) {
  if (roots.includes(name)) continue;
  const source = await locate(name, parserSource);
  const target = packages.get(source);
  if (target) await link(name, target, destination);
}
for (const file of [
  "packages/core/package.json", "packages/core/documents/mermaid-elements.ts",
  "packages/views/package.json", "packages/views/documents/mermaid-element-analysis.ts",
  "packages/views/scripts/mermaid-elements-worker.mjs", "packages/views/scripts/mermaid-elements.mjs",
  "packages/views/scripts/mermaid-elements-server.mjs",
  "packages/views/scripts/diagram-batch-protocol.mjs", "packages/views/scripts/mermaid-batch-worker.mjs",
  "packages/views/scripts/mermaid-analysis-session.mjs", "LICENSE", "NOTICE",
]) {
  await mkdir(dirname(join(destination, file)), { recursive: true });
  await cp(join(root, file), join(destination, file));
}
// Each disposable worker otherwise resolves hundreds of DOM modules. Bundle
// from the exported closure only, keeping the original files and licenses.
// jsdom reads its stylesheet relative to computed-style.js and resolves the
// XHR worker relative to its caller. Keep both paths valid after relocation.
const domEntry = "packages/views/scripts/mermaid-dom.mjs";
const jsdomRoot = await realpath(join(destination, "node_modules/jsdom"));
const helpers = join(jsdomRoot, "lib/jsdom/living/css/helpers");
const bundle = join(helpers, "mermaid-dom.mjs");
await symlink("../../xhr/xhr-sync-worker.js", join(helpers, "xhr-sync-worker.js"));
await build({
  absWorkingDir: destination,
  stdin: { contents: await readFile(join(root, domEntry), "utf8"), sourcefile: domEntry, resolveDir: destination },
  outfile: bundle,
  platform: "node",
  format: "esm",
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); const __dirname = import.meta.dirname;' },
  target: "node22",
  bundle: true,
  // css-tree reads package data using import.meta.url. Canvas is optional.
  external: ["css-tree", "canvas", "./xhr-sync-worker.js"],
});
await symlink(relative(dirname(join(destination, domEntry)), bundle), join(destination, domEntry));
await link("@multica/core", join(destination, "packages/core"), destination);
await writeFile(join(destination, "runtime-packages.json"), JSON.stringify(inventory, null, 2) + "\n");
