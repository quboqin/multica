#!/usr/bin/env node
// Unprivileged diagnostics only. No production capabilities or role loader.
import { pathToFileURL } from "node:url";
import { objects } from "./mac-validation/objects.mjs";
import { decide, policy, sha } from "./mac-validation/policy.mjs";

export async function main(argv) {
  const [action, ...args] = argv;
  if (action === "policy") return { policy_digest: policy };
  if (action === "diff") {
    const files = objects(".").diff(sha(args[0]), sha(args[1]));
    return { offline: true, files: files.length, ...decide("push", files) };
  }
  throw new Error("IDENTITY");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((result) => {
    console.log(JSON.stringify(result));
  }).catch((error) => {
    console.error(/^[A-Z_]+$/.test(error.message) ? error.message : "VALIDATION_BLOCKED");
    process.exitCode = 1;
  });
}
