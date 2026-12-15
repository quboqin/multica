# Native mobile document diagnostic

The existing `ci.yml` has an independent manual `diagnostic=native-mobile` entry.
Select `mobile_platform=android` (standard `ubuntu-latest`) or `ios` (standard
`macos-latest`) and a full same-repository `target_sha`. The workflow source SHA
and product checkout SHA are recorded separately. Ordinary PR/push/schedule gates,
Web/Go diagnostics and the 1800-second Go command budget are unchanged.

Release compilation and iOS boot readiness publish separate timestamped process lifecycle and output milestones. `build-progress.jsonl` records recognized compile/link/download or Gradle task output, hashing arbitrary output rather than exporting paths or credentials. A task output line is not a completion claim; only explicit outcomes are labeled. Android uses plain informational Gradle output without changing tasks or worker limits. Every five seconds the observer samples only the launched process and its descendants (PID/parent, executable category, CPU/RSS), plus host memory and available disk. Exit, pipe close and timeout remain distinct events in `lifecycle.jsonl`. The original Release 1800s and boot-readiness 180s budgets remain in force; a late close cannot convert a timed-out command into success.

```sh
gh workflow run ci.yml --repo quboqin/multica --ref feat/MAGI-77-document-port \
  -f diagnostic=native-mobile -f target_sha=<full-candidate-sha> -f mobile_platform=android
```

The execution owner dispatches; the developer hands over source and candidate.
This is a native core document diagnostic, not complete T10 or Stage acceptance.

## Lifecycle and actual coverage

On Android the driver watches the existing Maestro command states and filters
ADB events in memory from launch to the first email tap. The timeline uses
host receipt times. A missing resume event does not prove the app never ran.
On failure it checks the focused window once. Only a target window permits
sampling login markers. Only matching process events can identify a crash.
Missing evidence stays unknown. The private debug directory and raw device
output are excluded from the report. The driver closes its event stream
and stops only its own foreground ADB server. Server, emulator, controls,
Maestro, fixture and service completion are separate receipts.

- The driver refuses non-GitHub-hosted execution, shared local environment files,
  dirty candidate source and mismatched commits. It owns a fresh PostgreSQL 17
  cluster, migrations, API PID/SHA, synthetic user/workspace and local uploads.
  It reuses the desktop diagnostic's service lifecycle, not its UI tests.
- Android probes the installed SDK, installs the API 36 Google APIs x86_64 image,
  creates its own AVD, records the actual build fingerprint and forwards only
  port 18124 using `adb reverse`. The runner requires KVM. It builds and installs
  the candidate's real Release APK; no browser or Expo Go replaces the app.
- iOS records Xcode/SDK inventory, selects an installed compatible iPhone runtime,
  creates a new simulator UDID, and uses the repository's incremental
  `apps/mobile/scripts/ios-run.sh` for a Release simulator build without Metro.
  No signing team, device account or distribution archive is used. Missing or
  incompatible SDKs fail with evidence rather than becoming skips. Expo state is created
  under the diagnostic private directory through its shell-only home override; the
  real CLI probes and writes its own devicectl marker there. Runner HOME and shared
  Expo credentials are not modified, and cleanup removes this private state.
- `NATIVE_DOCUMENT_TEST=1` activates a guarded test-only Expo plugin: separate
  `ai.multica.mobile.documenttest` identity, development hosted runner only,
  loopback API only. Android cleartext exceptions cover localhost/127.0.0.1 only, with subdomains explicitly excluded.
  Production/staging builds do not activate the plugin. Authentication remains
  the normal native email/code UI; no session, JWT or test login route is injected.
- Maestro CLI **2.13.0**, Apache-2.0, is downloaded from its official release and
  checked against SHA256 `ccc536679ed35e3a84b7e9e5c364f2371204c291fb331fec8c00e3e496dda5ff`.
  It is a CI tool, not an app dependency. Java 17 is selected. Linux installs `libpulse0`, required by the emulator QEMU binary even with audio disabled. Simulator/emulator readiness deadlines are failures even when the stopped command returns zero. Analytics/update
  checks are disabled; no Maestro Cloud account or paid service is used.
- The flow reads and edits ordinary Markdown, verifies structured and unknown
  source is read-only, checks document edit and generic issue edit deep links,
  and records screenshots/video. A separate Playwright configuration orchestrates
  the TypeScript fixture and Maestro without a browser fixture; the normal Web
  matrix excludes these native tests. TestApiClient verifies the ordinary body/version
  changed and both protected bodies/versions remained identical. The unknown
  format uses a scoped synthetic DB fixture, not a supported production writer.
- Only sanitized logs, provenance, actual device/build identity, screenshots and
  completed video are uploaded. Missing visual evidence or failed server checks
  fail the diagnostic. Raw profiles, API credentials and database files are not
  artifacts. Cleanup shuts down/deletes only the created simulator/AVD/processes
  and synthetic workspace; cleanup failure remains a failure. Runner disposal is
  the final safety boundary if the job is forcibly cancelled.

No permission-change/409/412 draft-race matrix, physical device, remote object
storage, converter or Stage performance claim follows from this core flow. Those
remain separate acceptance work. Native build/visual success must come from the
actual runner report, never from local script or component tests.

Primary tool references: [release](https://github.com/mobile-dev-inc/Maestro/releases/tag/cli-2.13.0),
[selectors](https://docs.maestro.dev/reference/selectors/state-selectors),
[deep links](https://docs.maestro.dev/reference/commands-available/openlink),
[recording](https://docs.maestro.dev/reference/commands-available/startrecording).
