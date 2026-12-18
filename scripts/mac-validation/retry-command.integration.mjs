// One authenticated-query fixture, called by a distinct controller process.
// No signing keys or authority are provided to the child.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { controllerReply } from "./evidence.mjs";
import { control } from "./runtime.mjs";
import { commandResult } from "../mac-validation-bootstrap.mjs";

const { binding, config, directory, query } = JSON.parse(readFileSync(0, "utf8"));
const c = { directory, witness: { recovery: {
  begin(expected, taskId, checkId, request) {
    assert.deepEqual(expected, config);
    assert.equal(taskId, binding.taskId);
    assert.equal(checkId, binding.checkId);
    assert.deepEqual(request, binding);
    if (query.error) throw new Error(query.error);
    return query.value;
  },
} } };
process.exitCode = await commandResult(() => controllerReply(binding,
  () => control("resume", [binding.taskId, binding.checkId], c, { config }, assert.fail)),
(line) => process.stdout.write(line + "\n"), (line) => process.stderr.write(line + "\n"));
