// Wire objects are decoded at the ingress, manager and Checks API boundaries.
export type Config = {
  app_id: number
  fork_association?: boolean
  installation_id: number
  image_digest: string
  policy_digest: string
}
export type Scope = "install" | "processtree"
export type Envelope = { delivery: string, event: string, body: string, signature: string }
export type Request = {
  event?: string, ref?: string, pr?: number, source_repo_id?: number, source_ref?: string
  base_sha?: string, before?: string, tested_sha?: string, request?: string
  action?: string, invalidate?: number, subject?: string
}
export type Pull = {
  number: number, state: string, mergeable: boolean, merge_commit_sha: string, changed_files: number
  base: { repo: { id: number, full_name: string }, ref: string, sha: string }
  head: { repo: { id: number }, ref: string, sha: string }
}
export type Git = ReturnType<typeof import("./objects.mjs").objects>
export type Source = ReturnType<Git["source"]> & { tree: string }
export type Candidate = Awaited<ReturnType<typeof import("./intake.mjs").inspect>>["candidate"]
export type Plan = ReturnType<typeof import("./policy.mjs").task>
export type Lease = ReturnType<typeof import("./manager.mjs").lease>
export type Isolation = {
  image_digest: string, host_arch: string, os: string, arch: string, offline: boolean
  private_user: boolean, no_shares: boolean, no_credentials: boolean, fresh: boolean
  go_version: string, bash_version: string, bsd_tools: boolean
}
export type Cleanup = {
  stopped: boolean, unregistered: boolean, layer_removed: boolean, media_removed: boolean
  no_residue: boolean, verified_at: string
}
export type Receipt = Pick<Lease, "task_id" | "generation" | "input_digest" | "image_digest" | "tested_sha" | "lease_digest"> & {
  schema: number, os: string, arch: string, bash_version: string, go_version: string, cwd: string
  argv: string[], started_at: string, finished_at: string, duration_ms: number, exit_code: number | null
  signal: number | null, timed_out: boolean, cases: Record<string, number>, reason: string, evidence_digest: string
}
export type Reply = {
  schema: number, nonce: string, binding: string, state: string, allocated?: boolean
  isolation?: Isolation, cleanup?: Cleanup, receipt?: Receipt
}
export type Manager = (message: object, source?: Source) => Promise<Reply>
export type Client = ReturnType<typeof import("./checks.mjs").github>
export type Services = {
  git: Git, config: Config, github: Client, now: () => number, manager?: Manager
  keys?: { control: Buffer, webhook: Buffer }
}
export type Check = {
  id: number, app: { id: number }, name: string, head_sha: string, external_id: string
  status: string, conclusion: string | null, output: { summary: string }
}
export type Summary = {
  reason: string, started_at?: string | boolean, cleanup_digest?: string, receipt_digest?: string, evidence_digest?: string
}
export type Result = Summary & Partial<Pick<Receipt, "finished_at" | "duration_ms" | "exit_code" | "signal" | "go_version" | "bash_version">>
export type Entry = {
  plan: Plan, queued_at: string, expires_at: string, lease?: Lease, heartbeat?: string, dispatched?: boolean
  cancel?: boolean, revoked?: { reason: string, at: string }, isolation?: Isolation, result?: Result
  completed_at?: string, creating?: boolean, check_run_id?: number
  report?: {
    schema: number, task_id: string, generation: number, app_id: number, check_run_id: number
    external_id: string, name: string, head_sha: string, status: string, conclusion: string
    reason: string, decision_digest: string, receipt_digest: string | null, summary_digest: string, reported_at: string
  }
}
export type Job = {
  key: string, request: Request, candidate: Candidate, review: boolean, approved: boolean
  stale?: boolean, history: Record<Scope, Entry[]>
}
export type Ledger = {
  schema: number, cursor: string, slot: string | null, identity: string, quarantine: boolean
  jobs: Record<string, Job>
  deliveries: Record<string, { fingerprint: string, received_at: string, key?: string }>
}
export type Save = () => void
