import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// This is a codec test, not PlantUML semantic execution or an HTTP lifecycle test.
test("Java decodes the fixed Go/Node vector and rejects malformed batches", {
  skip: process.env.MULTICA_BATCH_JAVA_TEST !== "1", timeout: 60000,
}, () => {
  const temp = mkdtempSync(join(tmpdir(), "multica-batch-java-"));
  const name = `multica-batch-java-${process.pid}`;
  const fixture = JSON.parse(readFileSync(new URL("../server/internal/diagramanalysis/testdata/batch-v1.json", import.meta.url), "utf8"));
  try {
    for (const file of ["DiagramBatch.java", "DiagramBatchTest.java"])
      copyFileSync(new URL(`../docker/${file}`, import.meta.url), join(temp, file));
    for (const part of fixture.parts) {
      const root = join(temp, part.language); mkdirSync(root);
      writeFileSync(join(root, "frames.bin"), Buffer.from(part.framesHex, "hex"));
      const headers = ["Content-Type", "application/octet-stream", ...["protocol", "contract", "parser", "candidateHash", "batchHash", "subsetHash", "totalItems", "assignedItems"].flatMap((key) => [
        "X-Multica-" + key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()), String(part.response[key]),
      ])];
      writeFileSync(join(root, "headers.txt"), headers.join("\n") + "\n");
      for (const d of fixture.diagrams.filter((d) => d.Language === part.language)) writeFileSync(join(root, `${d.Index}.bin`), d.Body);
    }
    const input = execFileSync("tar", ["-cf", "-", "-C", temp, "."]);
    const output = execFileSync("docker", ["run", "--rm", "-i", "--name", name,
      "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--memory", "512m", "--memory-swap", "512m", "--pids-limit", "32", "--cpus", "1", "--user", "1000:1000",
      "--tmpfs", "/work:rw,nosuid,nodev,size=16m,uid=1000,gid=1000,mode=0700",
      "--tmpfs", "/tmp/jetty:rw,noexec,nosuid,nodev,size=1m,uid=1000,gid=1000,mode=0700",
      "--entrypoint", "/bin/sh", "plantuml/plantuml-server:jetty-v1.2026.10@sha256:3719f4a9b0b061f1aa42d14d130388f831954ca65685d521b6c5b72301e993e6",
      "-ec", "cd /work\ntar xf -\njavac DiagramBatch.java DiagramBatchTest.java\njava -Xmx256m DiagramBatchTest /work"],
    { input, encoding: "utf8", timeout: 50000, maxBuffer: 32768 });
    assert.match(output, /Passed \d+ Java batch codec assertions/);
    console.log(output.trim());
  } finally {
    try { execFileSync("docker", ["rm", "-f", name], { stdio: "ignore", timeout: 5000 }); } catch { /* --rm already removed this test's container. */ }
    rmSync(temp, { recursive: true, force: true });
  }
});
