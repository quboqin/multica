import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { parse } from "yaml";

const composeFile = new URL("../docker/plantuml-analysis.compose.yml", import.meta.url).pathname;
const sha = (value) => createHash("sha256").update(value).digest("hex");
const docker = (args, options = {}) => execFileSync("docker", args, {
  encoding: "utf8", timeout: 60000, maxBuffer: 1024 * 1024, ...options,
});

test("analysis isolation has no published ports or host paths and bounds the whole process tree", () => {
  const config = parse(readFileSync(composeFile, "utf8"));
  const service = config.services.plantuml;
  assert.equal(service.user, "1000:1000");
  assert.equal(service.read_only, true);
  assert.equal(service.init, true);
  assert.deepEqual(service.cap_drop, ["ALL"]);
  assert.ok(service.security_opt.includes("no-new-privileges:true"));
  assert.ok(service.mem_limit && service.memswap_limit && service.cpus && service.pids_limit);
  assert.equal(service.ports, undefined);
  assert.equal(service.volumes, undefined);
  assert.equal(service.configs, undefined);
  assert.ok(service.tmpfs.some((mount) => mount.startsWith("/tmp/jetty:") && mount.includes("size=1m")));
  assert.ok(service.networks.every((name) => config.networks[name].internal));
});

test("private compiled PlantUML analysis preserves bytes, limits and shared lifecycle", {
  skip: process.env.MULTICA_PLANTUML_ANALYSIS_TEST !== "1", timeout: 80000,
}, async () => {
  const project = `magi77-plantuml-analysis-${process.pid}`;
  const compose = (...args) => docker(["compose", "-f", composeFile, "-p", project, ...args]);
  let container;
  try {
    compose("up", "-d", "--no-build", "--wait");
    container = compose("ps", "-q", "plantuml").trim();
    const inspection = JSON.parse(docker(["inspect", container]))[0];
    assert.deepEqual(inspection.Mounts, [], "base image anonymous volumes must be overridden by bounded tmpfs");
    assert.match(inspection.HostConfig.Tmpfs["/tmp/jetty"], /size=1m/);
    const network = Object.values(inspection.NetworkSettings.Networks)[0];
    const base = `http://${network.IPAddress}:8080`;
    const request = (path, body, signal = AbortSignal.timeout(12000)) =>
      fetch(base + path, { method: "POST", body, signal });
    const source = "\uFEFF@startuml\r\nAlice -> Bob: 中文\r\n@enduml";
    const simpleStarted = performance.now();
    const response = await request("/analyze", source);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /application\/json/);
    const result = await response.json();
    const simpleMs = performance.now() - simpleStarted;
    assert.equal(result.contract, "diagram-elements-v1");
    assert.equal(result.parser, "plantuml@1.2026.10+semantic-model.32");
    assert.equal(result.sourceHash, sha(source));
    assert.equal(result.status, "counted");
    assert.equal(result.count, 3);
    assert.equal(result.count, Object.values(result.categories).reduce((sum, value) => sum + value, 0));
    for (const count of [1000, 1001]) {
      const body = "@startuml\n" + "A -> B: message\n".repeat(count - 2) + "@enduml";
      const analyzed = await (await request("/analyze", body)).json();
      assert.equal(analyzed.count, count);
      assert.equal(analyzed.sourceHash, sha(body));
    }
    for (const kind of ["mindmap", "wbs"]) {
      const body = `@start${kind}\n* Root\n** Child\n@end${kind}`;
      const analyzed = await (await request("/analyze", body)).json();
      assert.equal(analyzed.status, "counted");
      assert.equal(analyzed.kind, kind);
      assert.equal(analyzed.count, 3);
      assert.equal(analyzed.sourceHash, sha(body));
    }
    for (const [kind, body, count] of [
      ["activity", "\uFEFF@startuml\r\nif (test) then\r\nlabel target\r\n:中文;\r\nelse\r\n:right;\r\ngoto target\r\nendif\r\n@enduml", 6],
      ["activity", "\uFEFF@startuml\r\nlabel target\r\n:中文;\r\nwhile (again)\r\n:work;\r\ngoto target\r\nendwhile\r\nstop\r\n@enduml", 8],
      ["flow", '\uFEFF@startflow\r\nA "中文"\r\ne B "后续"\r\nw A\r\n@endflow', 4],
      ["files", "\uFEFF@startfiles\r\n/目录/文件\r\n/目录/文件\r\n@endfiles", 3],
      ["bpm", "\uFEFF@startbpm\r\n:中文;\r\n@endbpm", 3],
      ["chen", "\uFEFF@startchen\r\nentity 用户 {\r\n姓名\r\n}\r\n@endchen", 3],
      ["git", "\uFEFF@startgit\r\n* 中文 (说明)\r\n* 父\r\n@endgit", 3],
      ["packet", "\uFEFF@startpacketdiag\r\n0-31: 中文\r\n* 字段\r\n@endpacketdiag", 2],
      ["wire", "\uFEFF@startwire\r\n* A\r\n* B\r\nA -> B\r\nprint(\"中文\")\r\n@endwire", 4],
      ["board", "\uFEFF@startboard\r\n计划\r\n+开发\r\n++测试\r\n@endboard", 3],
      ["salt", "\uFEFF@startsalt\r\n{T\r\n根 | 属性\r\n+子 | [按钮]\r\n}\r\n@endsalt", 5],
      ["salt", "@startsalt\n{ {* File\nFile | Open | - | Close\n} | {/ A | A } }\n@endsalt", 8],
      ["salt", "\uFEFF@startsalt\r\n{ [OK] | 中文 }\r\n@endsalt", 3],
      ["json", '@startjson\n{"a":[{}, {}]}\n@endjson', 7],
      ["yaml", "@startyaml\na:\n  b: value\n@endyaml", 3],
      ["hcl", '@starthcl\na { call = fn({ x = "value" }) }\nb {}\n@endhcl', 4],
      ["gantt", "@startgantt\n[A] on {R} lasts 1 day\nthen [B] lasts 1 day\n@endgantt", 5],
      ["timing", "@startuml\nclock C with period 1\nanalog A\n@0\nA is 5\n@10\nA is 6\n@enduml", 4],
    ]) {
      const analyzed = await (await request("/analyze", body)).json();
      assert.equal(analyzed.kind, kind);
      assert.equal(analyzed.count, count);
      assert.equal(analyzed.sourceHash, sha(body));
    }
    for (const [body, expected] of [
      ["@startuml\nnot a valid diagram !\n@enduml", "invalid"],
      ["@startuml\n!include /etc/passwd\n@enduml", "invalid"],
      ["@startuml\n!includeurl http://127.0.0.1:8080/health\n@enduml", "invalid"],
      ["@startuml\n:work;\ngoto later\nlabel later\n:next;\n@enduml", "unsupported"],
      ["@startuml\n|A|\n|B|\nlabel target\n:work;\ngoto target\n@enduml", "unsupported"],
      ["@startsalt\n{ <<missing>> }\n@endsalt", "invalid"],
    ]) {
      const analyzed = await (await request("/analyze", body)).json();
      assert.equal(analyzed.status, expected);
      assert.equal(analyzed.count, null);
    }
    assert.equal((await request("/analyze", "x".repeat(2 * 1024 * 1024 + 1))).status, 413);
    for (const vertical of ["true", "false"]) {
      const body = "\uFEFF@startuml\r\n!pragma useVerticalIf " + vertical + "\r\nif (a) then\r\nlabel target\r\n:中文;\r\nelseif (b) then\r\n:second;\r\ngoto target\r\nelse\r\n:last;\r\nendif\r\n@enduml";
      const analyzed = await (await request("/analyze", body)).json();
      assert.equal(analyzed.kind, "activity");
      assert.equal(analyzed.count, 13);
      assert.equal(analyzed.sourceHash, sha(body));
      const rendered = await request("/png", body);
      assert.equal(rendered.status, 200);
      assert.deepEqual(Buffer.from(await rendered.arrayBuffer()).subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    }
    for (const title of ["中文", "A very very very very very very very very very very very very long decision"]) {
      const body = "\uFEFF@startuml\r\nswitch (" + title + ")\r\ncase (a)\r\nlabel target\r\n:第一;\r\ncase (b)\r\n:第二;\r\ngoto target\r\nendswitch\r\n@enduml";
      const analyzed = await (await request("/analyze", body)).json();
      assert.equal(analyzed.kind, "activity");
      assert.equal(analyzed.count, 6);
      assert.equal(analyzed.sourceHash, sha(body));
      const rendered = await request("/png", body);
      assert.equal(rendered.status, 200);
      assert.deepEqual(Buffer.from(await rendered.arrayBuffer()).subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    }
    for (const style of ["fork", "merge", "split"]) {
      const start = style === "split" ? "split" : "fork";
      const body = "\uFEFF@startuml\r\n" + start + "\r\nlabel target\r\n:第一;\r\n" + start + " again\r\n:第二;\r\ngoto target\r\nend " + style + "\r\n@enduml";
      const analyzed = await (await request("/analyze", body)).json();
      assert.equal(analyzed.kind, "activity");
      assert.equal(analyzed.count, 8);
      assert.equal(analyzed.sourceHash, sha(body));
      const rendered = await request("/png", body);
      assert.equal(rendered.status, 200);
      assert.deepEqual(Buffer.from(await rendered.arrayBuffer()).subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    }
    for (const repeat of [false, true]) {
      const body = "\uFEFF@startuml\r\n" + (repeat ? "repeat" : "while (again)") + "\r\nlabel target\r\n:中文;\r\n" + (repeat ? "repeat while (again)" : "endwhile") + "\r\n:after;\r\ngoto target\r\n@enduml";
      const analyzed = await (await request("/analyze", body)).json();
      assert.equal(analyzed.kind, "activity");
      assert.equal(analyzed.count, repeat ? 9 : 7);
      assert.equal(analyzed.sourceHash, sha(body));
      const rendered = await request("/png", body);
      assert.equal(rendered.status, 200);
      assert.deepEqual(Buffer.from(await rendered.arrayBuffer()).subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    }
    for (const prefix of ["|Lane|", "|Lane|\r\n|Lane|"]) {
      const body = "\uFEFF@startuml\r\n" + prefix + "\r\nwhile (again)\r\nlabel target\r\n:中文;\r\nendwhile\r\n:after;\r\ngoto target\r\n@enduml";
      const analyzed = await (await request("/analyze", body)).json();
      assert.equal(analyzed.status, "counted");
      assert.equal(analyzed.kind, "activity");
      assert.equal(analyzed.count, 8);
      assert.equal(analyzed.categories.containers, 1);
      assert.equal(analyzed.sourceHash, sha(body));
      const rendered = await request("/png", body);
      assert.equal(rendered.status, 200);
      assert.deepEqual(Buffer.from(await rendered.arrayBuffer()).subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    }
    const bpmImage = await request("/png", "@startbpm\nnew branch\n:Left;\nelse\n:Right;\nend branch\n@endbpm");
    assert.equal(bpmImage.status, 200);
    assert.deepEqual([...new Uint8Array(await bpmImage.arrayBuffer()).slice(0, 8)], [137,80,78,71,13,10,26,10]);
    const image = await request("/png", "@startuml\nAlice -> Bob\n@enduml");
    assert.equal(image.status, 200);
    assert.deepEqual([...new Uint8Array(await image.arrayBuffer()).slice(0, 8)], [137,80,78,71,13,10,26,10]);
    // A valid built-in regex operation exceeds the compute deadline without
    // bypassing PlantUML's separate 999-jump macro loop guard.
    const heavy = `@startuml
!$parts=%splitstr_regex("${"a".repeat(100000)}!", "a+a+b")
A -> B
@enduml`;
    const began = performance.now();
    const pending = request("/analyze", heavy);
    await delay(700);
    const busy = await request("/png", "@startuml\nA -> B\n@enduml");
    assert.equal(busy.status, 503);
    assert.equal((await request("/analyze", source)).status, 503);
    assert.equal((await pending).status, 504);
    const deadlineElapsedMs = performance.now() - began;
    assert.ok(deadlineElapsedMs < 11000);
    const controller = new AbortController();
    const disconnected = request("/analyze", heavy, controller.signal).catch((error) => error.name);
    await delay(700);
    controller.abort();
    assert.equal(await disconnected, "AbortError");
    assert.equal((await request("/analyze", source)).status, 503);
    // HttpServer cannot observe a peer disconnect until it writes. The hard
    // child deadline still bounds occupation; release waits for process reaping.
    await delay(8800);
    assert.equal((await (await request("/analyze", source)).json()).count, 3);
    const processes = docker(["top", container, "-eo", "pid,comm"]);
    assert.equal(processes.split("\n").filter((line) => /\bjava\s*$/.test(line)).length, 1);
    assert.ok(!/\b(dot|timeout)\s*$/m.test(processes));
    const manifest = JSON.parse(readFileSync(new URL("../docker/plantuml-model/upstream.json", import.meta.url), "utf8"));
    for (const [path, hashes] of Object.entries(manifest.files)) {
      const bytes = docker(["exec", container, "cat", `/opt/multica/plantuml-model/source/upstream/${path}`], { encoding: "buffer" });
      assert.equal(sha(bytes), hashes.patchedSha256);
    }
    assert.match(docker(["exec", container, "cat", "/opt/multica/plantuml-model/source/COPYING"]), /GNU GENERAL PUBLIC LICENSE/);
    assert.throws(() => docker(["exec", container, "touch", "/opt/forbidden"]));
    assert.throws(() => docker(["exec", container, "curl", "--noproxy", "*", "--connect-timeout", "1", "--max-time", "2", "http://1.1.1.1"]));
    console.log(JSON.stringify({ image: inspection.Image, sourceHash: result.sourceHash, modelSources: Object.keys(manifest.files).length, deadlineMs: 9000, deadlineElapsedMs, simpleMs, disconnectRecovery: true, remainingChildProcesses: 0 }));
  } finally {
    compose("down", "--volumes");
  }
});
