const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const Module = require("node:module");
const electron = require("electron");
const { platformPlan, allowsChild } = require("./isolation.cjs");
const root = process.env.MULTICA_E2E_PROFILE;
const repo = process.env.MULTICA_E2E_REPO;
const { api, fake } = platformPlan(process.platform, root, repo,
  process.env.MULTICA_E2E_API, process.env.MULTICA_E2E_FAKE_CLI);
const { recordMainEvent } = require("./progress.cjs");
const { observeRenderers } = require("./renderer-progress.cjs");
observeRenderers(electron.app, root);
recordMainEvent(root, "bootstrap");
process.on("uncaughtExceptionMonitor", () => recordMainEvent(root, "uncaught-exception"));
process.on("exit", (code) => recordMainEvent(root, "exit", code));
electron.app.on("browser-window-created", () => recordMainEvent(root, "window-created"));
const home = path.join(root, "home");
const appData = path.join(root, "app-data");
const userData = path.join(root, "user-data");
for (const dir of [
  home,
  path.join(home, ".multica"),
  appData,
  userData,
  path.dirname(fake),
  path.join(appData, "Multica Canary"),
]) {
  fs.mkdirSync(dir, { recursive: true });
}
fs.writeFileSync(
  path.join(root, "package.json"),
  JSON.stringify({ name: "multica-desktop-test", version: "0.10.0" }),
);
if (process.platform === "win32") {
  fs.copyFileSync(process.env.MULTICA_E2E_FAKE_CLI, fake);
} else fs.writeFileSync(
  fake,
  '#!/bin/sh\nif [ "$1" = version ]; then\n  printf \'{"version":"0.10.0-test"}\\n\'\n  exit 0\nfi\nprintf \'Test fixture refuses command\\n\' >&2\nexit 1\n',
  { mode: 0o700 },
);
fs.writeFileSync(
  path.join(home, ".multica/desktop_prefs.json"),
  JSON.stringify({ autoStart: false, autoStop: false }),
);
for (const dir of [userData, path.join(appData, "Multica Canary")]) {
  fs.writeFileSync(
    path.join(dir, "updater-preferences.json"),
    JSON.stringify({ automaticUpdates: false }),
  );
}
// The locators use English accessible names. Pin only the fixture's system
// preference, leaving the user's OS, renderer storage and login flow alone.
electron.app.getPreferredSystemLanguages = () => ["en-US"];
// Both os.homedir and Electron paths are used by the real main process.
os.homedir = () => home;
for (const [name, value] of Object.entries({
  home,
  appData,
  userData,
  sessionData: userData,
  logs: path.join(root, "logs"),
  downloads: path.join(root, "downloads"),
})) {
  electron.app.setPath(name, value);
}
electron.app.setAppPath(root);
electron.app.setAsDefaultProtocolClient = () => false;
const originalLoad = Module._load;
Module._load = function (name, ...rest) {
  if (name === "fix-path") return () => {};
  return originalLoad.call(this, name, ...rest);
};
const cp = require("node:child_process");
for (const method of [
  "execFile",
  "execFileSync",
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
]) {
  const original = cp[method];
  cp[method] = function (file, ...args) {
    fs.appendFileSync(
      path.join(root, "children.jsonl"),
      JSON.stringify({ method, file, args: args[0] }) + "\n",
    );
    const options = args.find((arg) => arg && typeof arg === "object" && !Array.isArray(arg));
    if (!allowsChild(method, file, fake, options))
      throw new Error("Isolated desktop test refused child: " + file);
    return original.call(this, file, ...args);
  };
}
electron.app.whenReady().then(() => {
  recordMainEvent(root, "ready");
  electron.session.defaultSession.webRequest.onBeforeRequest(
    (request, done) => {
      const url = new URL(request.url);
      const local =
        ["file:", "data:", "blob:", "devtools:"].includes(url.protocol) ||
        (["localhost", "127.0.0.1"].includes(url.hostname) &&
          url.port === api.port &&
          ["http:", "ws:"].includes(url.protocol));
      if (!local)
        fs.appendFileSync(
          path.join(root, "blocked-network.jsonl"),
          JSON.stringify({ origin: url.origin }) + "\n",
        );
      done({ cancel: !local });
    },
  );
});
recordMainEvent(root, "product-load");
const { desktopBuildIdentity } = require("./build-identity.cjs");
fs.writeFileSync(path.join(root, "product-identity.json"), JSON.stringify({
  ...desktopBuildIdentity(path.join(repo, "apps/desktop/out")), pid: process.pid,
}));
require(path.join(repo, "apps/desktop/out/main/index.js"));
recordMainEvent(root, "product-loaded");
