const path = require("node:path");

function platformPlan(platform, profile, repo, apiValue, fixture) {
  if (!["linux", "darwin", "win32"].includes(platform))
    throw new Error("Unsupported native desktop test platform");
  const paths = platform === "win32" ? path.win32 : path.posix;
  if (!profile || !repo || !paths.isAbsolute(profile) || !paths.isAbsolute(repo))
    throw new Error("Desktop tests require absolute isolated profile and repository paths");
  const api = new URL(apiValue);
  if (api.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(api.hostname) || api.username || api.password)
    throw new Error("Desktop tests require a local test API");
  if (platform === "win32" && (!fixture || !paths.isAbsolute(fixture) || paths.extname(fixture) !== ".exe"))
    throw new Error("Windows requires the test-built native CLI fixture executable");
  return { api, fake: paths.join(profile, "resources", "bin", platform === "win32" ? "multica.exe" : "multica") };
}

function allowsChild(method, file, fake, options) {
  return ["execFile", "execFileSync", "spawn", "spawnSync"].includes(method) &&
    file === fake && !options?.shell;
}

module.exports = { platformPlan, allowsChild };
