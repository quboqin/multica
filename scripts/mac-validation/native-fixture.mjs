// Synthetic fixtures; never a native execution or site attestation.
import { fixture } from "./fixture.mjs";
import { digest, commands, policy, utc } from "./policy.mjs";
import { inventoryDigest } from "./manager.mjs";
import { nativePolicy } from "./native.mjs";

export async function evidence() {
  const f = fixture(["scripts/install.sh"]);
  const job = await f.submit();
  await f.step();
  const { lease: token, plan } = job.history.install[0];
  const binding = digest(token);
  const supervisor = digest("native supervisor");
  const observer = digest("native observer");
  const identity_digest = digest("exclusive uid");
  const site_digest = digest("reviewed site");
  const resources = { kind: "native-v1", permit: digest("permit"), workspace: digest("workspace"), service: digest("service") };
  const proof = { kind: "native-v1", image_digest: token.image_digest, host_arch: "arm64", os: "darwin", arch: "arm64",
    os_version: "27.3.0", go_version: "1.27.4", bash_version: "3.2.57", bsd_tools: true, binding, policy_digest: policy,
    identity_digest, site_digest, supervisor, observer, offline: true, private_user: true, no_credentials: true,
    fresh: true, read_only: true, no_delegation: true, exclusive_identity: true, clean_sentinel: true,
    execution_policy: nativePolicy, tools_digest: digest("approved tools") };
  const read = (role) => ({ role, binding, identity_digest, site_digest, at: f.now(), tasks: 0, unknown: 0,
    baseline_unchanged: true, inventory_digest: digest("same kernel inventory"), evidence_digest: digest(role) });
  const inventory = { kind: "native-v1", binding, task_id: token.task_id, generation: token.generation, tested_sha: token.tested_sha,
    policy_digest: policy, identity_digest, site_digest, supervisor, observer, revoked_at: f.now(), verified_at: f.now(),
    resources, removed: resources, driver: [], independent: [], fenced: true, disarmed: true, permit_removed: true,
    writes_removed: true, service_removed: true, next_clean: true, primary: read(supervisor), secondary: read(observer) };
  const receipt = { schema: 1, kind: "native-exec-wait-v1", ...Object.fromEntries(["task_id", "generation", "tested_sha", "input_digest", "lease_digest", "image_digest"].map((key) => [key, token[key]])),
    os: "darwin", arch: "arm64", os_version: proof.os_version, bash_version: proof.bash_version, go_version: "1.27.4",
    cwd:commands.install.cwd,argv:commands.install.argv, started_at: token.issued_at, finished_at: utc(f.now()), collected_at: utc(f.now()), duration_ms: 0,
    exit_code: 0, signal: null, timed_out: false, reason: "PASS", evidence_digest: digest("exec wait"),
    execution_policy:nativePolicy,tools_digest:proof.tools_digest,approval_digest:digest("external approval"),executable:"/bin/bash",exec_success:true,waited:true };
  const reply = { binding, state: "finished", first_reason: "PASS", revoked_at: f.now(), isolation: proof, inventory,
    cleanup: { kind: "native-v1", stopped: true, permit_removed: true, writes_removed: true, service_removed: true,
      no_residue: true, verified_at: utc(f.now()), inventory_digest: inventoryDigest(binding, inventory) }, receipt,
    started_at: receipt.started_at, finished_at: receipt.finished_at, observation: { execution: "started", exit_code: 0, signal: null } };
  return { f, token, plan, binding, proof, inventory, resources, reply };
}
