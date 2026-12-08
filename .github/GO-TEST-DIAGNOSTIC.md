# Fixed-candidate Go diagnostics

Use the existing CI workflow, with `diagnostic=go` and a full same-repository
commit SHA. The workflow ref must contain the diagnostic implementation; it is
not the candidate. For the MAGI-83 follow-up, keep this exact target:

```bash
gh workflow run ci.yml --repo quboqin/multica --ref feat/MAGI-77-document-port \
  -f diagnostic=go -f target_sha=fb7dad79b68ef21bde562a74096c787a510246f7
```

The independent standard `ubuntu-latest` job checks out the workflow source
and candidate separately with read-only permissions. It records workflow ref,
workflow SHA, implementation checkout SHA, target SHA, candidate checkout SHA
and event SHA. The event SHA is not assumed to be a PR merge or target SHA.
No normal PR/push/schedule gate depends on this job. An empty `target_sha` still
runs normal CI; the default nonempty-target mode remains the Web diagnostic.

The job does not restore Go build/test caches. It records Go, Git and its helper
installation, input hashes, actual kernel/PID namespace/seccomp, CPU/memory,
disk and cgroup limits/usage before, during and after commands. A signal-zero
pidfd probe uses only its own child in a new process group, reports flags 0
and 4 with errno, and reaps the child. Unsupported capability is recorded as
incompatible, even if tests later pass; the image name is not capability proof.

The candidate creates `.env.worktree` using `make worktree-env`, then registers
it through `make up C=api` and stops that API before DB tests. This invokes the
existing managed environment without starting an agent daemon. PostgreSQL comes
only from the candidate's default Compose/`ensure-postgres.sh` path on 5432,
not an Actions Postgres service. The CI Compose override publishes Redis only on loopback 16379/DB 1.
Gotenberg stays on the candidate's single internal bridge, without published
ports. The Node diagnostic owns a fixed-destination TCP relay on 127.0.0.1:13080
to that container's inspected IP:3000; it verifies the Compose project/service
and internal bridge before listening. Docker's host can reach an internal
bridge IP, while a configured published port on that network may have no actual
listener. See [Docker internal networking](https://docs.docker.com/reference/cli/docker/network/create/#network-internal-mode---internal).
No external network, host-network mode, extra capability, daemon setting or
conversion restriction is changed. Health checks precede the tests. The relay
and its open sockets are closed before job-owned containers are removed.

The following two commands run serially, each with its own fresh test cache:

```bash
GOFLAGS=-p=1 GOMAXPROCS=2 GOMEMLIMIT=2GiB make env-exec ARGS='-- bash scripts/test-go.sh --race --only agent'
GOFLAGS=-p=1 GOMAXPROCS=2 GOMEMLIMIT=2GiB make test
```

The first failure does not suppress the second command. The agent and setup/
cleanup stages retain their 20-minute outer process-group deadline; only the
complete `make test` stage has a bounded 30-minute budget. The workflow job
limit stays 60 minutes. A further timeout requires evidence review, not automatic
budget growth. Each stage records its budget, start/end time, duration, original
exit code, signal and separate timestamped stdout/stderr log. Business test timeouts, default package selection, CLI guard,
Makefile preflight and migrations are unchanged. No `agentintegration` or real
agent smoke is enabled. The full command must produce a fresh PDF through the
existing `TestDocumentExportPrivateConverter` evidence output; missing/invalid
bytes fail the diagnostic, so an empty converter URL or skipped test cannot
count as coverage. This PDF is synthetic test data, not a user document.

Download `go-test-diagnostic-<target>-<run-id>` even after failure. It contains
`result.json`, per-command logs and `*-processes.jsonl`, `resources.jsonl`,
`capability.json`, converter
evidence and the PDF. Before cleanup, including readiness failure, it captures
container state/exit/OOM, requested and actual ports, network endpoints, Compose
status and bounded converter logs. Inspection excludes container environment
variables. Process snapshots traverse only the current stage's descendants,
including children started by worker threads, every five seconds and before the
outer deadline. They include PID/start identity, elapsed time, CPU ticks/delta,
and compiler/Go-driver/test-binary categories. Compiler `-p` values are reported
only within the candidate module; a test executable's name is read from its
`/proc` executable link, and its full package remains `unknown` when unverified.
Arguments, environment, process titles and unrelated job processes are not
emitted. PID start times guard against reuse. A short-lived process can fall
between samples; lack of an observed binary does not prove it never ran.
Timers stop on normal exit, spawn failure or timeout; the final snapshot and
original exit result remain in the artifact. Failed evidence collection remains visible and does not suppress
container cleanup or replace the original health failure. Environment files,
database credentials and auth profiles
are not uploaded; PostgreSQL URL credentials and task tokens are redacted from
logs. Cleanup stops the managed API and job-owned containers; the disposable VM
is also reclaimed by Actions. The runner entry refuses local/shared hosts.

This is evidence for one candidate, not formal functional QA or release approval.
After new commits, rerun the required gates on the final head. The environment
role dispatches the diagnostic and hands its run URL/source SHA/target SHA to
independent QA; developers should not report unexecuted remote commands as passed.
