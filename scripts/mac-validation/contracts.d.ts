// Wire objects are decoded at the ingress, manager and Checks API boundaries.
export type Config = {
  app_id: number
  deployment: string
  fork_association?: boolean
  installation_id: number
  image_digest: string
  policy_digest: string
  pr42?: { repo_id:number, pr:number, source_repo_id:number, source_ref:string, ref:string, head_sha:string, base_sha:string }
  adoption?: {record: {executed_sha: string, nodes: string[], [key: string]: unknown}, signature?: string}
}
export type Scope = "install" | "processtree"
// Schema 2 remains an execution receipt at its exact tested_sha. Schema 3
// separately records the holder's adoption decision for a different object.
export type AdoptionPlan = {
  schema: 1, repo_id: number, pr: 42, source_ref: string, base_sha: string
  executed_sha: string, nodes: [string, string, string], tree: string
  input_digest: string, environment_digest: string, deployment: string
  approved_at: string, expires_at: string
}
export type AdoptedCheckSummary = {
  schema: 3, kind: "adopted-execution-v1", repo_id: number, deployment: string
  executed_sha: string, subject_sha: string, executed_on_subject: boolean
  event: "pr" | "push", before: string | null, after: string | null
  pr_head: string, merge_sha: string, scope: Scope
  source_check_id: number, source_generation: number, source_summary_digest: string
  source_task_id: string, source_receipt_digest: string, source_cleanup_digest: string
  source_evidence_digest: string, source_digest: string, input_digest: string
  environment_digest: string, policy_digest: string, plan_digest: string
  target_approval_digest: string, target_digest: string, generation: number
  check_run_id: number, issued_at: string, expires_at: string
  revocation_head: string, activation_digest: string | null
}
export type AdoptionOperation = {
  operation: "adoption", method: "route" | "verify" | "publish" | "seal" | "ci" | "withdraw" | "expire" | "observe" | "merge-ready"
  args: { subject?: string, event?: "pr" | "push", run_id?: number, request?: Request, delivery?: string }
}
export type Envelope = { delivery: string, event: string, body: string, signature: string }
export type Request = {
  event?: string, ref?: string, pr?: number, source_repo_id?: number, source_ref?: string
  base_sha?: string, before?: string, tested_sha?: string, request?: string
  action?: string, invalidate?: number, subject?: string, target?: string
  authorization?: { record: object, signature: string }, accepted_at?: string
}
export type Pull = {
  number: number, state: string, mergeable: boolean, merge_commit_sha: string, changed_files: number
  base: { repo: { id: number, full_name: string }, ref: string, sha: string }
  head: { repo: { id: number, full_name?:string }, ref: string, sha: string }
}
export type Git = ReturnType<typeof import("./objects.mjs").objects>
export type Source = ReturnType<Git["source"]> & { tree: string }
export type Candidate = Awaited<ReturnType<typeof import("./intake.mjs").inspect>>["candidate"]
export type Plan = ReturnType<typeof import("./policy.mjs").task>
export type Lease = ReturnType<typeof import("./manager.mjs").lease>
export type VMIsolation = {
  kind?: never
  image_digest: string, host_arch: string, os: string, arch: string, offline: boolean
  private_user: boolean, no_shares: boolean, no_credentials: boolean, fresh: boolean
  go_version: string, bash_version: string, bsd_tools: boolean, os_version: string
  no_clipboard: boolean, no_agent: boolean, network_devices: number, clean_sentinel: boolean
}
export type NativeIsolation = {
  execution_policy: string, tools_digest: string
  kind: "native-v1", image_digest: string, host_arch: string, os: string, arch: string, os_version: string
  go_version: string, bash_version: string, bsd_tools: boolean, binding: string, policy_digest: string
  identity_digest: string, site_digest: string, supervisor: string, observer: string, offline: boolean
  private_user: boolean, no_credentials: boolean, fresh: boolean, read_only: boolean, no_delegation: boolean
  exclusive_identity: boolean, clean_sentinel: boolean
}
export type Isolation = VMIsolation | NativeIsolation
export type Cleanup = {
  kind?: never
  stopped: boolean, unregistered: boolean, layer_removed: boolean, media_removed: boolean
  no_residue: boolean, verified_at: string, inventory_digest: string
} | { kind: "native-v1", stopped: boolean, permit_removed: boolean, writes_removed: boolean, service_removed: boolean,
  no_residue: boolean, verified_at: string, inventory_digest: string }
export type Receipt = Pick<Lease, "task_id" | "generation" | "input_digest" | "image_digest" | "tested_sha" | "lease_digest"> & {
  kind?: "native-exec-wait-v1", execution_policy?: string, tools_digest?: string, approval_digest?: string,
  executable?: string, exec_success?: boolean, waited?: boolean
  schema: number, os: string, os_version: string, arch: string, bash_version: string, go_version: string, cwd: string
  argv: string[], started_at: string, finished_at: string, collected_at: string, duration_ms: number, exit_code: number | null
  signal: number | null, timed_out: boolean, cases?: Record<string, number | Round[]>, reason: string, evidence_digest: string
}
export type Round = { round: number, descendants_killed: boolean, drain_passed: boolean, drain_iterations: number }
export type Observation = {
  execution: "not_started" | "started" | "unknown", exit_code: number | null, signal: number | null
}
export type Reply = {
  inventory?: InventoryProof, fault?: string, started_at?: string, finished_at?: string
  cleaning?: boolean, revoked_at?: number, first_reason?: string, observation?: Observation, active?: string | null, quarantine?: boolean
  schema: number, nonce: string, binding: string, state: string, allocated?: boolean
  isolation?: Isolation, cleanup?: Cleanup, receipt?: Receipt
}
export type Manager = (message: object, source?: Source) => Promise<Reply>
export type Client = ReturnType<typeof import("./checks.mjs").github>
export type Services = {
  git: Git, config: Config, github: Client, now: () => number, manager?: Manager
  keys: { control: import("node:crypto").KeyObject, channel: import("node:crypto").KeyObject,
    witness: import("node:crypto").KeyObject, webhook?: Buffer }
  gate: Omit<ReturnType<typeof import("./checks.mjs").reportGate>, "registerRetry">
  reporter: (task: string) => Promise<{ check_run_id: number, report?: Entry["report"] }>
  authority: (request: Challenge) => Promise<{ record: Checkpoint, signature: string }>
  sequence: () => number, caughtUp: () => boolean, guard: () => void
}
export type Check = {
  id: number, app: { id: number }, name: string, head_sha: string, external_id: string
  status: string, conclusion: string | null, output: { summary: string }
}
export type Summary = {
  reason: string, first_reason?: string, execution?: string, os_version?: string, started_at?: string, cleanup_digest?: string, receipt_digest?: string, evidence_digest?: string
}
export type Result = Summary & Partial<Pick<Receipt, "finished_at" | "duration_ms" | "exit_code" | "signal" | "go_version" | "bash_version">>
export type Entry = {
  plan: Plan, queued_at: string, expires_at: string, lease?: Lease, heartbeat?: string, dispatched?: boolean
  recover?: boolean, failureProof?: "pending" | "verified", observation?: Observation, first_reason?: string, waiting?: boolean, cancellation?: Request, authorization?: Request
  conflict?: boolean, cancel?: boolean, revoked?: { reason: string, at: string }, isolation?: Isolation, result?: Result
  completed_at?: string, creating?: boolean, check_run_id?: number
  report?: {
    schema: number, task_id: string, generation: number, app_id: number, check_run_id: number
    external_id: string, name: string, head_sha: string, status: string, conclusion: string
    reason: string, decision_digest: string, receipt_digest: string | null, summary_digest: string, reported_at: string
  }
}
export type Job = {
  key: string, request: Request, candidate: Candidate, review: boolean, approved: boolean
  delivery: string, created_at: string, grant?: Request, revocation?: Request, conflict?: string
  stale?: boolean, history: Record<Scope, Entry[]>
}
export type Ledger = {
  adoption_transfers?: { request: Request, delivery: string, observation: object,
    proof: { record: object, signature: string } }[]
  schema: number, received: number, cursor: string, slot: string | null, identity: string, quarantine: boolean
  outcomes: Record<string, object>, jobs: Record<string, Job>, sequence: number, origin: string
  inbox: Record<number, { record: DeliveryHeader, signature: string, request?: Request, received_at?: string, fingerprint?: string }>
  deliveries: Record<string, { fingerprint: string, received_at: string, key?: string, sequence?: number, header?: string, proof?: {record: DeliveryHeader, signature: string}, rejection?: string }>
}
export type Save = () => void

export type DeliveryHeader = {
  sequence: number, deployment: string, delivery: string, event: string, digest: string, captured_at: string, semantics: string
}
export type Resources = { kind?: never, guest: string, layer: string, media: string } | {
  kind: "native-v1", permit: string, workspace: string, service: string
}
export type NativeRead = {
  role: string, binding: string, identity_digest: string, site_digest: string, at: number
  tasks: number, unknown: number, baseline_unchanged: boolean, inventory_digest: string, evidence_digest: string
}
export type NativeInventory = {
  kind: "native-v1", binding: string, task_id: string, generation: number, tested_sha: string, policy_digest: string
  identity_digest: string, site_digest: string, supervisor: string, observer: string, revoked_at: number, verified_at: number
  resources: Resources, removed: Resources, driver: Resources[], independent: Resources[], fenced: boolean, disarmed: boolean
  permit_removed: boolean, writes_removed: boolean, service_removed: boolean, next_clean: boolean
  primary: NativeRead, secondary: NativeRead
}
export type InventoryProof = {
  kind?: never
  resources: Resources, removed: Resources, driver: Resources[], independent: Resources[], fenced: boolean,
  powered_off: boolean, group_stopped: boolean, disarmed: boolean
} | { kind?: never, never_claimed: true } | NativeInventory
export type Sample = {
  state: "finished", binding: string, collected_at: string, observation: Observation, started_at: string, finished_at: string,
  timed_out: boolean, cases?: Receipt["cases"], evidence_digest: string, run?: Receipt
}
export type Driver = {
  arm(binding: string, token: Lease): Promise<boolean>
  disarm(binding: string): Promise<boolean>
  emergencyStop(binding: string, cause?: string): void
  fault(binding: string): { binding: string, cause: string, at: number } | undefined
  revoked(token: Lease): boolean
  auditInventory(binding: string | null): Promise<Resources[]>
  available(): Promise<boolean>
  inventory(): Promise<Resources[]>
  clone(binding: string, image: string): Promise<{ binding: string, resources: Resources, isolation: Isolation }>
  start(binding: string, input: Pick<Lease, "task_id" | "command_id">, source: Source):
    Promise<{ binding: string, observation: Observation }>
  observe(binding: string, final?: boolean): Promise<Sample | (Omit<Sample, "state" | "cases" | "evidence_digest" | "collected_at"> & { state: "exited", sample_closed?: boolean }) | { state: "running", binding: string }>
  fenceAndDestroy(binding: string, resources?: Resources, stop?: {binding:string,cause:string,at:number}): Promise<{
    native?: NativeInventory
    binding: string, removed?: Resources, observation?: Observation, exit?: Omit<Sample, "cases" | "evidence_digest" | "collected_at">, fenced: boolean, group_stopped: boolean,
    powered_off: boolean, unregistered: boolean, layer_removed: boolean, media_removed: boolean
  }>
}
export type Witness = {
  retired?(name: string, owner: { id: string, pid: number }, head: string): boolean
  head(name: string): string | null
  commit(name: string, previous: string | null, next: string, record: string): void
}
export type Challenge = {
  purpose: "report" | "audit" | "release", target: string, nonce: string
}
export type Checkpoint = Challenge & {
  deployment: string, head: string, sequence: number, cursor: string, expires_at: string
  active: boolean, revoked: boolean, complete: boolean, job: Job
  delivery: { id: string, key: string, fingerprint: string, before?: string, after?: string,
    semantics?: string, proof?: { record: DeliveryHeader, signature: string } }
  latest: Record<Scope, {
    task_id: string, generation: number, check_run_id: number | null, execution: Observation["execution"] | null
    receipt_digest: string | null, cleanup_digest: string | null, evidence_digest: string | null
  }>
}
export type GuestMonitor = {
  arm(input: Pick<Lease, "task_id" | "command_id">, digest: string, uid: number, tools: { go: string, bash: string }): Promise<{
    isolated: boolean, read_only: boolean, credentials_absent: boolean
    collectAndStopGroup(pid: number): Promise<{
      task_id: string, input_digest: string, group_stopped: boolean, cases: Receipt["cases"], evidence_digest: string
    }>
  }>
}
