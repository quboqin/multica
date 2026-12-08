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
not an Actions Postgres service. The additional CI Compose override publishes
private Gotenberg only on loopback 13080 and Redis only on loopback 16379/DB 1.
It inherits the candidate's Gotenberg image, network, capability, resource and
external-download restrictions unchanged. Health checks precede the tests.

The following two commands run serially, each with its own fresh test cache:

```bash
GOFLAGS=-p=1 GOMAXPROCS=2 GOMEMLIMIT=2GiB make env-exec ARGS='-- bash scripts/test-go.sh --race --only agent'
GOFLAGS=-p=1 GOMAXPROCS=2 GOMEMLIMIT=2GiB make test
```

The first failure does not suppress the second command. Each has an outer
20-minute process-group deadline, start/end time, duration, exit code, signal
and separate log. Business test timeouts, default package selection, CLI guard,
Makefile preflight and migrations are unchanged. No `agentintegration` or real
agent smoke is enabled. The full command must produce a fresh PDF through the
existing `TestDocumentExportPrivateConverter` evidence output; missing/invalid
bytes fail the diagnostic, so an empty converter URL or skipped test cannot
count as coverage. This PDF is synthetic test data, not a user document.

Download `go-test-diagnostic-<target>-<run-id>` even after failure. It contains
`result.json`, per-command logs, `resources.jsonl`, `capability.json`, converter
evidence and the PDF. Environment files, database credentials and auth profiles
are not uploaded; PostgreSQL URL credentials and task tokens are redacted from
logs. Cleanup stops the managed API and job-owned containers; the disposable VM
is also reclaimed by Actions. The runner entry refuses local/shared hosts.

This is evidence for one candidate, not formal functional QA or release approval.
After new commits, rerun the required gates on the final head. The environment
role dispatches the diagnostic and hands its run URL/source SHA/target SHA to
independent QA; developers should not report unexecuted remote commands as passed.
