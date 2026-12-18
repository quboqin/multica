import { spawnSync } from "node:child_process";
import { requireValid, sha, digest } from "./policy.mjs";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** @param {string} path */
export function safePath(path) {
  requireValid(typeof path === "string" && !/[\p{Cc}:\\]/u.test(path) &&
    path.split("/").every((part) => part && ![".", "..", ".git"].includes(part.toLowerCase())), "PATH");
  return path;
}

// A private, complete, administrator-maintained mirror. No checkout, archive
// attributes, submodules, replacement refs, textconv, hooks or external diffs.
/** @param {string} directory */
export function objects(directory) {
  /** @param {string[]} args @param {string} [input] */
  function git(args, input) {
    const result = spawnSync("git", ["--no-replace-objects", "-c", "core.hooksPath=/dev/null",
      "-c", "safe.directory=" + directory, ...args], {
      cwd: directory, input, timeout: 60_000, maxBuffer: 256 * 1024 ** 2,
      env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "" },
    });
    requireValid(result.status === 0 && !result.error, "OBJECTS");
    return result.stdout;
  }
  /** @param {string[]} args */
  function lines(args) {
    const data = utf8.decode(git(args));
    requireValid(!data || data.endsWith("\0"), "TRUNCATED");
    return data ? data.slice(0, -1).split("\0") : [];
  }
  /** @param {string} hash */
  function commit(hash) {
    const raw = utf8.decode(git(["cat-file", "commit", sha(hash)]));
    const [tree, ...headers] = raw.split("\n\n", 1)[0].split("\n");
    requireValid(tree.startsWith("tree "));
    return { tree: sha(tree.slice(5)), parents: headers.filter((line) => line.startsWith("parent ")).map((line) => sha(line.slice(7))) };
  }
  /** @param {string} base @param {string} tip */
  function ancestor(base, tip) {
    git(["merge-base", "--is-ancestor", sha(base), sha(tip)]);
  }
  /** @param {string} base @param {string} tip */
  function diff(base, tip) {
    ancestor(base, tip);
    return lines(["diff-tree", "--no-commit-id", "--no-ext-diff", "--no-textconv", "--no-renames",
      "-r", "--name-only", "-z", base, tip, "--"]).map(safePath).sort();
  }
  /** @param {string} tree */
  function manifest(tree) {
    const seen = new Set();
    const files = lines(["ls-tree", "-rzl", sha(tree)]).map((line) => {
      const match = /^(100644|100755) blob ([a-f0-9]{40}) +(\d+)\t(.+)$/.exec(line);
      requireValid(match, "UNSAFE_ENTRY");
      const [, mode, hash, size, path] = match;
      const normalized = safePath(path).normalize("NFD").toLowerCase();
      requireValid(!seen.has(normalized), "COLLISION");
      seen.add(normalized);
      return { mode, hash: sha(hash), size: Number(size), path };
    });
    const size = files.reduce((n, file) => n + file.size, 0);
    requireValid(files.length && files.length <= 50000 && size <= 240 * 1024 ** 2, "SOURCE_SIZE");
    return files;
  }
  /** @param {string} tree */
  function source(tree) {
    const files = manifest(tree);
    const batch = git(["cat-file", "--batch"], files.map((f) => f.hash + "\n").join(""));
    let offset = 0;
    for (const { hash, size } of files) {
      const header = hash + " blob " + size + "\n";
      requireValid(batch.toString("ascii", offset, offset + header.length) === header, "BLOB");
      offset += header.length + size;
      requireValid(batch[offset++] === 10, "BLOB");
    }
    requireValid(offset === batch.length, "BLOB");
    return { tree, files, batch, input_digest: digest([tree, files, digest(batch)]) };
  }
  /** @param {number} number @param {string} head @param {string} merge */
  function pullRefs(number, head, merge) {
    requireValid(Number.isSafeInteger(number) && number > 0);
    for (const [ref, hash] of [["head", head], ["merge", merge]]) {
      const actual = git(["rev-parse", "--verify", "refs/pull/" + number + "/" + ref]).toString().trim();
      requireValid(actual === hash, "PULL_REF");
    }
  }
  function checkTip(tip) {
    requireValid(git(["rev-parse", "--is-bare-repository"]).toString().trim() === "true" &&
      git(["rev-parse", "--is-shallow-repository"]).toString().trim() === "false" &&
      git(["rev-parse", "--verify", "refs/heads/qqb_main"]).toString().trim() === sha(tip), "MIRROR");
  }
  function checkMirror(tip) {
    checkTip(tip);
    git(["fsck", "--full", "--strict", "--no-dangling"]);
    const missing = git(["rev-list", "--objects", "--all", "--missing=print", "--no-object-names"]).toString();
    requireValid(!missing.includes("?"), "PARTIAL");
    checkTip(tip);
  }
  return { commit, ancestor, diff, manifest, source, pullRefs, checkTip, checkMirror };
}

// Run by the mirror owner on a dedicated bare repository. The reader sees
// only a verified, immutable generation after the supervisor publishes it.
export function synchronize(directory, tip, pulls) {
  const refs = ["refs/heads/qqb_main"];
  for (const { number, head, merge } of pulls) {
    requireValid(Number.isSafeInteger(number) && number > 0, "PR");
    sha(head);
    sha(merge);
    refs.push("refs/pull/" + number + "/head", "refs/pull/" + number + "/merge");
  }
  const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "fetch.fsckObjects=true",
    "-c", "http.followRedirects=false", "fetch", "--atomic", "--no-recurse-submodules",
    "--no-tags", "--no-auto-maintenance", "https://github.com/quboqin/multica.git",
    ...refs.map((ref) => (ref.startsWith("refs/pull/") ? "+" : "") + ref + ":" + ref)], {
    cwd: directory, timeout: 120_000, stdio: "ignore", env: { PATH: "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "https", GIT_TERMINAL_PROMPT: "0" },
  });
  requireValid(result.status === 0 && !result.error, "SYNC");
  const mirror = objects(directory);
  mirror.checkMirror(tip);
  for (const { number, head, merge } of pulls) mirror.pullRefs(number, head, merge);
  return digest([tip, pulls]);
}
