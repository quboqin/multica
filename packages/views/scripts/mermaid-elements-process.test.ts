// @vitest-environment node
import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { analyzeMermaidSource } from "./mermaid-elements.mjs";

vi.mock("node:child_process", { spy: true });
const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
let child: ChildProcess | undefined;
afterEach(() => { vi.mocked(spawn).mockRestore(); });

it("enforces the parent deadline even when the child event loop cannot service timers", async () => {
  vi.mocked(spawn).mockImplementationOnce((_command, _args, options) => {
    child = actual.spawn(process.execPath, ["-e", "while(true) {}"], options);
    return child;
  });
  await expect(analyzeMermaidSource("flowchart TB\nA-->B")).rejects.toThrow("timeout");
  expect(child?.signalCode).toBe("SIGKILL");
  expect(typeof child?.pid).toBe("number");
  expect(() => process.kill(child!.pid!, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
}, 15000);

it("kills and reaps a child that exceeds the output budget", async () => {
  vi.mocked(spawn).mockImplementationOnce((_command, _args, options) => {
    child = actual.spawn(process.execPath, ["-e", "process.stdout.write('x'.repeat(16384)); setInterval(()=>{},1000)"], options);
    return child;
  });
  await expect(analyzeMermaidSource("flowchart TB\nA")).rejects.toThrow("output_size");
  expect(child?.signalCode).toBe("SIGKILL");
});

it.runIf(process.platform !== "win32")("terminates descendants holding the output pipe when cancelled", async () => {
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  vi.mocked(spawn).mockImplementationOnce((_command, _args, options) => {
    child = actual.spawn(process.execPath, ["-e", `
      require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {stdio:'inherit'});
      process.stdout.write('ready'); setInterval(()=>{},1000);
    `], options);
    child.stdout!.once("data", started);
    return child;
  });
  const controller = new AbortController();
  const result = analyzeMermaidSource("flowchart TB\nA", { signal: controller.signal });
  await ready;
  controller.abort();
  await expect(result).rejects.toThrow("cancelled");
  expect(child?.signalCode).toBe("SIGKILL");
  expect(child!.stdout!.closed).toBe(true);
  expect(child!.stderr!.closed).toBe(true);
  expect(() => process.kill(-child!.pid!, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
});

it.runIf(process.platform !== "win32")("waits for init to reap a ready descendant after pipe close", async () => {
  const controller = new AbortController();
  let closed = false;
  let probes = 0;
  const kill = process.kill.bind(process);
  const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (closed && pid === -child!.pid! && signal === 0 && ++probes === 1) return true;
    return kill(pid, signal);
  });
  try {
    vi.mocked(spawn).mockImplementationOnce((_command, _args, options) => {
      child = actual.spawn(process.execPath, ["-e", `
        require('node:child_process').spawn(process.execPath, [
          '-e', "process.stdout.write('ready'); setInterval(()=>{},1000)"
        ], {stdio:'inherit'});
      `], options);
      child.once("close", () => { closed = true; });
      child.stdout!.once("data", () => controller.abort());
      return child;
    });
    await expect(analyzeMermaidSource("flowchart TB\nA", { signal: controller.signal })).rejects.toThrow("cancelled");
    expect(child?.signalCode).toBe("SIGKILL");
    expect(probes).toBeGreaterThanOrEqual(2);
    expect(() => kill(-child!.pid!, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  } finally { spy.mockRestore(); }
});

it("does not give the child caller credentials or NODE_OPTIONS", async () => {
  vi.stubEnv("MERMAID_TEST_CREDENTIAL", "secret");
  try {
    vi.mocked(spawn).mockImplementationOnce((_command, _args, options) => {
      expect(options?.env).toEqual({ NODE_NO_WARNINGS: "1" });
      return actual.spawn(process.execPath, ["-e", "process.stdout.write('{}')"], options);
    });
    await analyzeMermaidSource("flowchart TB\nA");
  } finally { vi.unstubAllEnvs(); }
});
