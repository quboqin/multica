import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, mkdirSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const source = fileURLToPath(new URL("../docker/plantuml-model/", import.meta.url));
const manifest = JSON.parse(readFileSync(join(source, "upstream.json"), "utf8"));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("PlantUML semantic patch reverses to the recorded normalized upstream sources", () => {
  const temp = mkdtempSync(join(tmpdir(), "multica-plantuml-source-"));
  try {
    for (const [path, hashes] of Object.entries(manifest.files)) {
      const original = join(source, "upstream", path);
      assert.equal(sha(readFileSync(original)), hashes.patchedSha256, path);
      mkdirSync(dirname(join(temp, path)), { recursive: true });
      copyFileSync(original, join(temp, path));
      assert.match(readFileSync(original, "utf8"), /GNU General Public License/);
    }
    execFileSync("git", ["apply", "--unidiff-zero", "--reverse", join(source, "semantic-model.patch")], { cwd: temp });
    for (const [path, hashes] of Object.entries(manifest.files))
      assert.equal(sha(readFileSync(join(temp, path))), hashes.normalizedUpstreamSha256, path);
    assert.match(readFileSync(join(source, "COPYING"), "utf8"), /GNU GENERAL PUBLIC LICENSE/);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("actual PlantUML models obey semantic counts and preserve unknown results", {
  skip: process.env.MULTICA_PLANTUML_MODEL_TEST !== "1", timeout: 120000,
}, () => {
  const name = `multica-plantuml-model-${process.pid}`;
  const image = "plantuml/plantuml-server:jetty-v1.2026.10@sha256:3719f4a9b0b061f1aa42d14d130388f831954ca65685d521b6c5b72301e993e6";
  try {
    const output = execFileSync("docker", ["run", "--rm", "--name", name,
      "--network", "none", "--read-only", "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges", "--memory", "512m", "--memory-swap", "512m",
      "--pids-limit", "32", "--cpus", "1", "--user", "1000:1000",
      "--tmpfs", "/work:rw,nosuid,nodev,size=128m,uid=1000,gid=1000,mode=0700",
      "--mount", `type=bind,src=${source},dst=/src,readonly`, "--entrypoint", "/bin/sh", image,
      "-ec", `cd /work
jar xf /plantuml.war WEB-INF/lib/plantuml-1.2026.10.jar
printf '%s  %s\\n' '${manifest.jarSha256}' WEB-INF/lib/plantuml-1.2026.10.jar | sha256sum -c -
javac -cp WEB-INF/lib/plantuml-1.2026.10.jar -d classes $(find /src/upstream -name '*.java') /src/grammar/GrammarExpression.java /src/activity/ActivityElements.java /src/PlantUMLElements.java /src/PlantUMLElementsTest.java
printf 'A -> B\\n' > /work/include.puml
java -Xmx256m -Djava.awt.headless=true -DPLANTUML_SECURITY_PROFILE=SANDBOX -cp classes:WEB-INF/lib/plantuml-1.2026.10.jar PlantUMLElementsTest /src/testdata
printf '@startuml\\nA -> B\\n@enduml' | /usr/bin/timeout --signal=KILL 9s java -Xmx256m -Djava.awt.headless=true -DPLANTUML_SECURITY_PROFILE=SANDBOX -cp classes:WEB-INF/lib/plantuml-1.2026.10.jar PlantUMLElements
if java -Xmx256m -cp classes:WEB-INF/lib/plantuml-1.2026.10.jar PlantUMLElements >unsafe.out 2>unsafe.err; then exit 1; fi
test ! -s unsafe.out
test "$(cat unsafe.err)" = 'analyzer failed'
`], { encoding: "utf8", timeout: 100000, maxBuffer: 128 * 1024 });
    assert.match(output, /Passed \d+ actual parser cases/);
    const response = JSON.parse(output.split("\n").find((line) => line.startsWith('{"contract":')));
    assert.equal(response.sourceHash, sha("@startuml\nA -> B\n@enduml"));
    assert.equal(response.status, "counted");
    assert.equal(response.count, 3);
    assert.equal(response.count, Object.values(response.categories).reduce((a, b) => a + b, 0));
    console.log(output.trim());
  } finally {
    // Only this test's uniquely named container may be stopped after a timeout.
    try { execFileSync("docker", ["rm", "-f", name], { stdio: "ignore", timeout: 10000 }); } catch { /* --rm already reaped it */ }
  }
});
