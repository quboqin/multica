# Isolated Electron document tests

These opt-in native Electron tests run the built product main process, preload and renderer against the checkout's local test API. They do not use a browser page in place of Electron. On Linux, use an available X display (or Xvfb). The ordinary Playwright configuration excludes this directory.

Start only the API in a foreground terminal with `make env-exec ARGS='-- make api-dev'`; stop that process when finished. This does not start an agent daemon or invoke environment garbage collection. Build the renderer with this environment's actual API/WebSocket/app origins injected at **build time**, then run:

```sh
# Example ports; replace them with this checkout's managed environment ports.
VITE_API_URL=http://localhost:18124 \
VITE_WS_URL=ws://localhost:18124/ws \
VITE_APP_URL=http://localhost:13044 \
pnpm --filter @multica/desktop exec electron-vite build
make env-exec ARGS='-- pnpm exec playwright test --config playwright.desktop.config.ts'
```

`electron-vite` reads `VITE_API_URL`, `VITE_WS_URL` and `VITE_APP_URL`; check the managed environment supplies these values. Setting them only when launching Electron does not change a previously built renderer. For a full standard desktop build, use the desktop package's `build` script separately.

Each test creates a unique profile under `.artifacts/desktop/`. The bootstrap isolates `os.homedir()`, Electron home/appData/userData/sessionData and the Canary profile, disables daemon auto-start and automatic updates, and supplies a test-created CLI. That CLI answers only `version`; probes and all execution commands fail. Other Node child processes are rejected and recorded in `children.jsonl`. Renderer requests are restricted to local files and the selected local test API. No shared preferences, real agent CLI or real agent account are used. These restrictions are test instrumentation, not a production security sandbox.

Navigation uses the product's `workspace:open-path` event and memory router. Reloads exercise persisted desktop tabs. `TestApiClient` creates and deletes isolated fixture resources. Translation tests insert a fixture runtime and simulate deterministic worker results in the test database; they do not prove real-provider execution.

Authentication is seeded once before reloading the renderer. Account-switch scenarios replace that stored token once and wait for the authenticated shell before navigating; do not stack initialization scripts that rewrite different identities on every reload. Document navigation waits for the requested document's owner marker, not whichever document was previously visible.

Test output after authentication includes a trace and failure screenshot in `.artifacts/desktop/results` (override with `DESKTOP_E2E_OUTPUT_DIR` to retain separate attempts); the attached profile path locates main-process and child-process logs. These tests cover the scenarios named in the specs, not installer, updater, OS integration, native mobile or complete cross-platform acceptance. Run production builds and platform acceptance separately.

The full suite includes private PlantUML rendering and DOCX/PDF/ZIP exports. Start checkout-owned converters with the pinned configuration in `docker-compose.selfhost.yml`, verify their internal health endpoints, and provide `PLANTUML_URL` and `OFFICE_PREVIEW_URL` to both the API and test command. The export test fails when either URL is missing; it does not silently skip conversion. Keep converters private and stop only the instances created for the test. Download verification listens to Electron’s native `will-download` completion, and printing uses the product window’s `printToPDF`. Preserve the resulting files for text, image and resource-hash checks.

The isolated main process reports English as its preferred system language so the English role selectors work on non-English hosts. This does not change OS settings or the authentication callback. The suite does not test OS locale detection.

## Web and desktop collaboration

Use the same isolated API and built Electron app as above. Start the local Web app
against that API and set `PLAYWRIGHT_BASE_URL` to its loopback HTTP origin with
an explicit port. The API needs its own idle, single-slot private Mermaid service
for the renderer contention test and a private PlantUML service for the five
diagram restore test. Keep unrelated parser workloads separate.

```sh
pnpm exec playwright test --config playwright.document-cross.config.ts
```

This opt-in configuration loads only the cross-client cases. Two accounts edit
one document from the same version, then a separate case exercises offline
conflict recovery. A third case synchronizes two real saves of different Mermaid
documents and checks the rejected draft and its explicit retry. The saved
versions case compares the same two historical snapshots on both clients and
steps through removed, modified and added blocks with a newer version present.
The restore case compares versions on Web, restores the original snapshot and
opens it in a separate desktop session to edit all five diagram types.
The tests gate outgoing requests without synthesizing server responses. Ordinary desktop checks
still need only the services specified for their respective scenarios.

## Optional native runner diagnostic

`CI` (`.github/workflows/ci.yml`) mode `diagnostic=native-desktop` accepts a full `target_sha` and one `native_platform` standard GitHub-hosted runner: `ubuntu-latest`, `windows-latest`, or `macos-latest`. The workflow implementation is checked out at `github.workflow_sha` separately from the candidate. `scripts/native-desktop-diagnostic.mjs` verifies both SHAs and refuses candidate environment files or tracked changes. Record both values when requesting execution; a successful old candidate is not a gate for a later commit.

The private PostgreSQL cluster uses only loopback TCP, with Unix sockets disabled so distro defaults cannot select a shared system directory. This lifecycle is also used by the mobile diagnostic. A source-side Playwright reporter records step categories, parent IDs, selected Electron API names and timestamps even when setup never finishes. It omits arbitrary step titles, assertion values and error text. A persistent `lifecycle.jsonl` also records command start/spawn/exit/close, owned PID and deadline termination. PostgreSQL startup/stop records loopback reachability, postmaster PID and a sanitized server-log tail while the command is pending. `report.json` checkpoints the active stage before waiting. A deadline is a failure even if termination returns exit zero. The source-side reporter does not change candidate assertions or timeout budgets. PostgreSQL launch output goes directly to a private file: a running server inheriting a launcher output handle must not keep Node waiting for pipe closure after `pg_ctl` has exited.

This entry builds the candidate's actual Electron main/preload/renderer, then runs the complete `documents`, `manual-merge`, `columns`, and `readonly-draft` specs. It covers native editing, offline recovery, conflict handling, columns, and retained drafts after permission changes. It does **not** cover exports/private conversion, the complete desktop suite, Android/iOS, Stage load, S3, installers, or signing. Those need their own environment and acceptance evidence. Regular PR/push/schedule gates and the separate Go diagnostic are unchanged.

Every invocation creates a new PostgreSQL 17 cluster on loopback port 15439, a synthetic `native_documents` database, and an API on port 18124. Clients use loopback; the candidate API retains its existing all-interface listener inside the disposable VM. This workflow creates no public ingress, proxy or tunnel. It probes the installed binaries and records their actual versions, OS/kernel/architecture, memory, lockfile hash, migration version, stage durations and exits. Linux installs PostgreSQL/Xvfb and, when PG17 is absent from the available packages, prepares the [official PGDG repository](https://www.postgresql.org/download/linux/ubuntu/) for the actual distribution with the published signing-key fingerprint; macOS uses Homebrew PostgreSQL; Windows requires the runner's PostgreSQL 17 binaries. No existing PostgreSQL service/database is reused, no environment GC runs, and no daemon starts. This core-only entry uses the API's existing single-process hub; it does not claim Redis or conversion coverage. Missing capabilities fail the job rather than skipping tests.

Windows uses a Go-built `fixture.exe` copied to the isolated bundled-CLI path. POSIX uses the restricted shell fixture. Both answer only `version`; daemon/probe/agent commands fail. The child guard rejects shell execution even when the executable matches. Linux uses Xvfb; Windows/macOS launch their actual Electron executable without Linux sandbox flags. The fixture records native video in addition to screenshots and local traces.

The driver is restricted to disposable GitHub-hosted runners. It closes its own API process tree and stops its own PostgreSQL cluster before deleting its newly created private directory. Only sanitized reports/logs and synthetic UI PNG/WebM files are uploaded from `native-report/public/`. Raw traces, JWT-bearing profiles and the database are never artifact inputs. If cleanup fails the job fails and retains private files only on the ephemeral runner for teardown; it does not clean unrelated paths. A forced job termination relies on hosted-runner destruction and must not be reported as a successful lifecycle check.

Maintainer execution (source ref and candidate SHA must both be recorded):

```sh
gh workflow run ci.yml --ref <workflow-source-ref> \
  -f diagnostic=native-desktop -f target_sha=<full-candidate-sha> -f native_platform=windows-latest
```

Use one explicit platform per run; inspect the report before claiming native-platform acceptance. Standard runner availability and preinstalled tool versions are documented by [actions/runner-images](https://github.com/actions/runner-images); the probe result, not that inventory alone, is execution evidence.

Candidate fixtures emit enumerated begin/end phases for API preparation, binary resolution, launch, tracing, first window, session injection, reload and first assertion. Every five seconds, an unfinished phase records owned process/exit/window state and early main bootstrap events. Product-log tails are exported only as byte counts, error/warning categories and SHA256 fingerprints; arbitrary text, URLs, selected content and credentials remain private. A fixture change requires recording a new candidate SHA, not just a newer workflow source. The original 180-second test and 1200-second suite budgets remain unchanged.

Renderer evidence distinguishes window creation from loading, DOM readiness, process loss and execution-context availability. A non-gating CDP observer records context creation/destruction; the unchanged authentication callback emits fixed markers when it actually starts and finishes writing the session. Completion records document readiness without exporting storage contents. Main-process snapshots include renderer PID, frame IDs, CPU/RSS and URL scheme only. Observer attachment failure is recorded, not treated as readiness. These observations do not bypass authentication, change deadlines or establish a cause until the failing runner produces them.

For an explicitly requested A/B investigation, `desktop_probe=page-first` (default) dispatches the preceding Page constant, and `desktop_probe=no-page-probe` omits only that call. Both retain the same read-only CDP observations and original Page authentication callback, storage writes, reload and assertions. For local execution set `DESKTOP_E2E_PROBE_MODE` to the same value. No probe promise is awaited before authentication. `evaluate-called` now marks the original authentication call, after the optional probe; callback entry is separately observed. Per-fixture page/auth IDs and probe IDs correlate dispatch, completion, observed rejection category and teardown without exporting expressions, parameters, error text or credentials. Missing binding acknowledgements alone do not prove the callback never ran.

`desktop_scope=first` selects only the original `columns.spec.ts` scenario collected first on Ubuntu. Earlier versions selected a sheet by array order. The default `core` retains all seven scenarios. For an A/B experiment use the same candidate and runner class and record each source SHA and mode.

The passive diagnostic uses `first` with `desktop_probe=page-first` and requires matching workflow and candidate commits. Locally set `DIAGNOSTIC_DESKTOP_SCOPE=first` and select the columns file alone. The 180-second test deadline, 1200-second group deadline and zero retries are unchanged. A single scenario covers only that case.

This scope installs passive hooks before Electron launch in the locked Playwright 1.58.2 worker. Compare `driver-tree`, `driver-default` and `driver-bound` by connection, channel and frame. Each main-world reset creates a new wait ordinal. Check which wait was awakened before comparing sends and responses by connection and request ID. Separate `page-probe`, `cdp-probe` and `auth` origins. Match the original call to the existing renderer markers and outer completion. The observer sends no commands and is removed after the first assertion or teardown. Check `report.json` field `rendererCleanup` separately for every observed renderer PID, including earlier processes replaced during navigation. Missing or truncated evidence leaves cleanup unverified.

The driver records memory availability, filesystem space and Linux cgroup memory limits/usage (not applicable on Windows/macOS). It hashes the built output, while the actual Electron bootstrap independently hashes the bytes it is about to load and records its PID. These digests are compared before private profiles are removed. They establish output identity alongside checkout/build provenance, not an embedded runtime commit or a Next runtime SHA. Evidence includes only fingerprints/counts/PIDs; private profile paths, authentication traces and payloads are excluded from public artifacts.

The first-window session step records the original Page operation, entry into its frame, main-world and helper readiness, and the sends and replies for that operation only. The observer scopes the pinned in-process Playwright driver to one async call and restores its hooks on completion or teardown. An unavailable observer is reported as a gap in evidence. Protocol payloads, authentication values and exception text are excluded. The Electron main process registers a fixed console marker listener on web-contents creation before authentication. It records listener readiness, callback entry, completion of both storage writes and the point immediately before return, independently of the asynchronous binding. Compare the run-local identifiers and monotonic timestamps with the final pre-close snapshot. The fixture reports application closure separately from the driver's cleanup of its process tree and ports.

Tracing and failure screenshots start after reload and the first authenticated assertion. A session setup timeout therefore has only the sanitized progress evidence. Run the isolated observer checks with `pnpm exec playwright test --config playwright.desktop.config.ts e2e/desktop/auth-observer.spec.ts`. They use Chromium without an account. A native diagnostic still requires the original Electron fixture and real first assertion.
