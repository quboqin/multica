# Release runbook

## Normal release

Release this fork from a reviewed commit on `qqb_main` in `quboqin/multica`,
using a new stable semantic version tag such as `v0.6.2`. The Release workflow
intentionally has no manual trigger: a tag push is the only event that can
publish binaries, Homebrew formulae, and container images. Prerelease and dirty
tags are rejected. Tags are repository-wide: never push upstream tags in bulk.

The verification job requires the tag to resolve to the checked-out commit in
the history of `origin/qqb_main`. The most recent **push** runs of both `CI` and
`Mobile Verify` for that exact commit must have completed successfully; a PR
merge-ref result or a manual run is not sufficient. `ci-gate` verifies all
selected CI jobs and only accepts skips for unselected scopes. Mobile Verify
runs on every `qqb_main` push/PR to make this release check unambiguous.

After the independent Mac cutover, release verification also requires the
trusted `multica-magic` App (ID 4739483) checks `mac-push-install-v1` and
`mac-push-processtree-v1` on that exact push commit. It reads every Check page,
recomputes the App-reported before-to-commit range with local Git objects,
and validates the scope, policy, latest generation and execution/cleanup
summary. Selected checks require success; only independently recomputed
unselected scopes may be skipped. Missing, wrong-source, conflicting, pending,
cancelled, failed, future or reversed-time results block release. Completion
age alone does not expire an otherwise valid result. Release also requires
the current protected verifier's authenticated delivery/latest/revocation
readback to match both Check IDs and exact summary digests before and after
the GitHub reads. Git ancestry and old green icons cannot prove authorization.
PR/manual/scheduled receipts cannot substitute for push receipts. This reader
does not schedule tests or write Checks.

The release then checks Homebrew publisher credentials, runs Go tests and
`govulncheck`, and publishes CLI/Homebrew, multi-architecture container images,
Helm, and Windows/Linux Desktop. macOS Desktop publication is optional and runs
alongside the required publishers; its Apple credentials are checked only in
`desktop-mac`. The vulnerability scan is fail-closed by default.
GoReleaser is pinned to v2.20.2 for the changelog author/co-author fields and
template helpers. It still accepts the current `brews` formula configuration
with a deprecation warning; keep it to preserve the existing macOS/Linux
Homebrew formula channel. Its `check` command exits 2 for that known deprecation
while confirming the schema is valid. Run `check` and a snapshot build before
changing the pin/schema, and inspect other errors separately. A schema check
alone does not validate changelog templates.

Desktop signing uses a pnpm patch for `app-builder-lib@26.8.1` to keep the
temporary keychain password separate from the certificate import passwords.
When upgrading electron-builder, run `apps/desktop/scripts/signing-keychain.test.mjs`
and remove the patch only after confirming the upstream implementation passes.
This regression test uses fake credentials; a signed and notarized macOS build
is still required to validate the real signing setup. Web Docker dependency
stages must copy `patches/`, even when a patched package belongs to an omitted app.

## One-time GitHub configuration

1. Merge the intended product and pipeline changes into `qqb_main`. Make it the
   repository default branch so scheduled workflows also verify it.
2. Enable Actions. Require `ci-gate` and `Mobile Verify`'s `mobile` job for PRs
   (select the actual check names after their first run). Protect `qqb_main`
   against force pushes/deletion; restrict changes to published `v*` tags.
   Before pushing the cutover commit, preserve strict ruleset 24712889 and its
   Actions 15368 sources, then independently add and prove the App 4739483
   sources for `mac-pr-install-v1` and `mac-pr-processtree-v1`. Keep all four
   checks required. Do not remove the two hosted Mac jobs until the exact
   preceding candidate has real App receipts and missing-result protection
   has been demonstrated. The final cutover SHA needs its own fresh approval,
   independent Mac runs and four Check results; the preceding SHA is not a
   receipt source. Repeat push verification on the actual merged commit.
3. Create public `quboqin/homebrew-tap`, initialized with a `main` branch.
   GoReleaser writes `Formula/multica.rb` there; the tap's branch stays `main`.
4. Create a fine-grained token limited to that tap with Contents read/write.
   Save it as `HOMEBREW_TAP_GITHUB_TOKEN` in **quboqin/multica** Actions secrets.
   Allow the publishing identity to write the tap, or configure a PR workflow
   there. The automatically issued `GITHUB_TOKEN` does not grant cross-repo write.
5. Add `MAC_CSC_LINK` (base64 Developer ID Application .p12),
   `MAC_CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and
   `APPLE_TEAM_ID` as repository secrets. macOS release builds require these,
   sign with `forceCodeSigning`, and notarize both architectures. Windows/Linux
   currently remain unsigned. None of these credentials belongs in source files.
6. After the first publish, verify GHCR packages are public (or provision read
   credentials on private-image deployment hosts) and linked to this repository.
   The workflow's `GITHUB_TOKEN` publishes packages with `packages: write`.

This pipeline publishes a GitHub Release before Desktop uploads finish. Keep
immutable releases disabled with this design: immutable releases cannot accept
later assets or same-tag replacement. To adopt immutability, first change all
publishers to stage a draft, finalize after all uploads, then update Homebrew.
`release-complete` is a deployment gate, not an atomic public-release transaction.

## Optional macOS Desktop publication

`release-complete` does not depend on `desktop-mac`. It verifies all six CLI
targets (including Darwin), Windows/Linux Desktop assets and updater feeds, and
both container architectures after the required publishers finish. Apple
credential, signing, notarization, upload, or macOS asset-validation failures do
not block this gate or an enabled production deployment. `desktop-mac` uses
job-level `continue-on-error`; failures remain visible in its steps, warning,
and job summary, but do not make the workflow fail.

macOS still requires Developer ID signing and Apple notarization. After both
architectures upload, that job separately verifies the macOS installers,
blockmaps, and updater references. A successful `release-complete` or overall
workflow does **not** imply that macOS downloads or updates are available. Check
`desktop-mac`'s packaging and asset-verification steps before announcing them.

The asset verifier supports `--scope=required` for the main gate and
`--scope=mac` for the macOS job. Omitting the option (or using `--scope=all`)
still requires all platforms for an explicit full-release audit.

Because macOS remains in the same workflow, the overall run stays in progress
while Apple is processing, even after the required release/deployment completes.
The workflow-wide `release-stable` concurrency lock also remains held, so a new
tag's workflow waits for the older run to finish. This preserves ordering of
shared updater feeds and Homebrew publication across versions. Making later
releases independent of that wait requires separating macOS publication and
designing its cross-version publication ordering.

Workflow changes apply to new tags pointing at the reviewed change. Re-running
an older tag uses that tag's workflow; do not move `v0.7.1` or another existing
tag to apply this policy retroactively.

## Channels and connection defaults

| Purpose | Destination |
| --- | --- |
| Release assets | `https://github.com/quboqin/multica/releases` |
| Install scripts | `https://raw.githubusercontent.com/quboqin/multica/qqb_main/scripts/` |
| Homebrew CLI | `quboqin/tap/multica` |
| Backend / web images | `ghcr.io/quboqin/multica-backend`, `ghcr.io/quboqin/multica-web` |
| Helm | `oci://ghcr.io/quboqin/charts/multica` |
| Desktop web origin | `https://multica.magicefire.xyz:18443` |
| Desktop API origin | `https://multica-api.magicefire.xyz:18444` |
| Desktop WebSocket | `wss://multica-api.magicefire.xyz:18444/ws` |

The packaged Desktop reads `~/.multica/desktop.json` when present; otherwise it
uses these fork defaults. Dev `VITE_*` overrides remain development-only. App
identity/protocol and local data paths have not been renamed; this is an upgrade
distribution, not a side-by-side branded app. Users of the official distribution
must explicitly install the fork once. Mobile app publication is separate.

Connect a standalone CLI with:

```sh
multica setup self-host \
  --server-url https://multica-api.magicefire.xyz:18444 \
  --app-url https://multica.magicefire.xyz:18443
```

CLI `multica update`, Desktop updates/bootstrap, the download page and in-product
install commands all use this fork. Explicit `multica setup cloud` still means
the upstream cloud. Self-hosted daemon background updates remain default-off;
operators may opt in with `MULTICA_DAEMON_AUTO_UPDATE=true` after testing upgrades.
Desktop-managed daemons update with the bundled CLI, not independently.

## Optional automatic production upgrades

The repository variable `ENABLE_PRODUCTION_DEPLOY` defaults to disabled. Set it
to the exact string `true` only after provisioning an existing Compose stack and
testing the deployment procedure. No infrastructure is created by this workflow.

Create the `production` GitHub Environment. Allow `v*` tags as deployment sources
(the calling workflow is a tag run, not a branch run). Configure:

| Kind | Name | Value |
| --- | --- | --- |
| Variable | `DEPLOY_HOST` | SSH host name or IPv4 address, without a port |
| Variable | `DEPLOY_PORT` | SSH port, 1–65535; defaults to 22. This deployment uses 23022. |
| Variable | `DEPLOY_USER` | Account with Docker and deployment-directory access |
| Variable | `DEPLOY_PATH` | Absolute path to an existing deployment; no spaces |
| Secret | `DEPLOY_SSH_KEY` | Dedicated SSH private key |
| Secret | `DEPLOY_KNOWN_HOSTS` | Independently verified SSH host public-key entry |
| Variable | `MULTICA_GITHUB_APP_SLUG` | GitHub App slug from `https://github.com/apps/<slug>` |
| Variable | `MULTICA_GITHUB_APP_CLIENT_ID` | GitHub App OAuth client ID |
| Variable | `MULTICA_GITHUB_APP_ID` | Numeric GitHub App ID |
| Secret | `MULTICA_GITHUB_WEBHOOK_SECRET` | GitHub App webhook signing secret |
| Secret | `MULTICA_GITHUB_APP_CLIENT_SECRET` | GitHub App OAuth client secret |
| Secret | `MULTICA_GITHUB_APP_PRIVATE_KEY` | Full PEM private key, including BEGIN/END lines and actual newlines |
| Secret | `MULTICA_TELEGRAM_SECRET_KEY` | Base64-encoded 32-byte encryption key for saved Telegram Bot tokens |
| Secret | `MULTICA_WECOM_SECRET_KEY` | Separate base64-encoded 32-byte encryption key for saved WeCom bot credentials |

The production deployment job requires all six GitHub App settings and both
channel encryption keys. It reads them from `production`, maps the App settings
to the backend's `GITHUB_*` names (without the `MULTICA_` prefix), and keeps the
channel key names unchanged. `deploy-selfhost-env.py` checks that both channel
keys decode to exactly 32 bytes before any SSH connection and again before
Compose runs. Exit cleanup removes the private transfer payload from the runner
and attempts to remove it from the host. After backing up the existing `.env`, the host
stages the updated settings for Compose; it persists them to `.env` only after
health and database checks succeed. Other `.env` settings are preserved. Manual
invocations without the optional fourth JSON-file argument retain existing integration
settings. Failed upgrades retain the previous `.env`; new containers may already
be running with the staged credentials, so inspect them before recovery.

Generate each channel key separately with `openssl rand -base64 32` and keep it
stable across releases. Changing it makes saved bot credentials unreadable and
requires reconnecting the bots. Telegram Bot tokens and WeCom Bot ID/Secret are
entered through Multica's message-channel connection UI; they are not these
deployment encryption keys. The Compose file already maps both keys into the
backend, so supplying them enables the channel connection endpoints after restart.

For a non-default SSH port, the known-hosts entry must identify
`[host]:port`, for example `[multica.magicefire.xyz]:23022`. Compare the host-key
fingerprint with the server console or an existing trusted record before saving
it; `ssh-keyscan` alone does not establish trust. Both SSH commands and SCP file
transfers use `DEPLOY_PORT` with strict host-key verification.

Install Docker Compose and Python 3 on that host. Its deployment directory must
contain a production `.env`, with `postgres` and `backend` already running under the Compose
project configured by the supplied file (`multica` unless explicitly configured).
For private GHCR packages, authenticate Docker on the host before enabling
deployment; the workflow does not send registry tokens to the host. Keep database,
JWT, VCS encryption, mail and storage secrets in the server `.env`.

For this deployment set `FRONTEND_ORIGIN` and `MULTICA_APP_URL` to
`https://multica.magicefire.xyz:18443`. Configure the reverse proxy separately:
18443 serves web, 18444 serves API and `/ws`. Use Compose's loopback bindings;
the public HTTPS ports are proxy ports, not a reason to expose raw containers.

After `release-complete`, `deploy.yml` checks the tag again, transfers that tag's
Compose file/script over host-verified SSH and executes `deploy-selfhost.sh`.
It pulls both images, stops frontend/backend writers, backs up PostgreSQL and
the local uploads volume, starts the new containers (including normal startup
migrations), and checks internal web/API health plus the expected backend commit.
Successful image selection is persisted to `.env`, the Compose file and
`.current-release`. Backups are private files under `DEPLOY_PATH/backups/`.

This process causes downtime. Object-store files require a separate storage
backup/versioning policy; the built-in upload backup covers only the local volume.
Health checks do not prove login, permissions, WebSocket or Documents/Collections
behavior. Verify those with a test account after deployment. Backup retention and
off-host copies are operator responsibilities.

On backup/startup/health failure, the script fails and does **not** attempt a
database rollback. Inspect the backup and container state before restarting or
restoring. A backup failure after stopping writers can leave the old service
stopped. A hard interruption can leave `.deploy-lock`; remove it only after
checking there is no deployment still running. GitHub and host-side locks prevent
overlapping upgrades; the production job is never cancelled by a newer release.

## Per-release procedure

1. Merge the release PR into `qqb_main`; obtain both Actions push workflows and
   both independent App push checks on the actual commit P, not its PR head.
2. Verify a clean checkout at P. The existing authorized operator starts the
   protected `verifier release-session <P> <tag> <UTC-until>` through its installed
   launcher. The same protected process composes real services, four read-only
   checks and `verifyCurrentPush`; custody independently repeats the validation.
   Only its streamed `ready` permits the release owner to create/push that exact
   unused tag through the normal approved process, while the verifier stays in
   the foreground until completion or its bounded deadline. A saved ready file
   is not authorization. No package.json version bump is required for Desktop.

   Tag `verify` uses two official v4 artifact-name challenges with fresh nonces,
   then strictly consumes the original App's separate non-Required receipt on P.
   The second challenge binds all four read values. It rejects current revocation,
   unknown authority, changed generations/witness, stale attempts, missing or
   expired receipts even when old GitHub test checks remain green. Actions has
   only contents/actions/checks read, its own artifact runtime upload and the
   independently approved public `MAC_RELEASE_DEPLOYMENT` and exact
   `MAC_RELEASE_UNTIL` bindings; it receives
   no App key, mTLS, operator or FD3 capability.

   **Not deployed or approved for live release.** The exact protected binding,
   launch command, five-minute session/30-second common witness boundary,
   program/manifest migration, official API assumptions and outstanding live
   acceptance are specified in
   [RELEASE-SESSION.md](../scripts/mac-validation/RELEASE-SESSION.md).
   The protected `release-retry` entry can start a new attempt only after old
   owner/reporter retirement and original-ID write reconciliation. It retains
   history and rechecks current signed authority; it never renews old approval.
   Default missing transport, permission, deployment binding or any real evidence
   fails closed. Do not tag until independent review and actual same-version
   acceptance close those conditions. The old standalone `check-release-ci.mjs`
   without authenticated services remains unable to authorize release.

3. Wait for `release-complete`: it requires CLI/Homebrew, Windows/Linux Desktop,
   images and Helm publishers; validates required asset names, nonempty uploads,
   checksum entries and per-architecture updater references; and verifies both
   image architectures. Check macOS publication separately in `desktop-mac`.
   It does not download every installer or execute it. Installation and a real
   A-to-B update test remain necessary acceptance checks.
4. If automatic deployment is enabled, inspect its result and backups. Otherwise
   deploy the exact image tag manually using the self-hosting guide.
5. Check Documents/Collections access, persistent data, live updates and daemon
   connectivity. On two successive versions test `brew upgrade`, `multica update`
   and Desktop's actual download/restart flow on each supported platform.

Use `Desktop Smoke Build` with `qqb_main` for unsigned Windows/Linux packaging
checks without publication. Release retries are serialized; do not move an
existing tag to different code. Fix product failures in a new patch release.

Release notes use GoReleaser's GitHub changelog to credit commit authors and
recognized co-authors between the previous and current tags. Keep all commits,
including documentation, tests, and chores, so their authors are credited too.
Commit-subject `@` characters are separated from the following text with an HTML
comment; only the generated author mentions populate GitHub's Contributors list.

CI and release jobs require Go `~1.27.4`: at least 1.27.4, while accepting
newer 1.27 patches. This security floor is independent of the development
minimum in `server/go.mod`. A plain `1.27.x` can resolve to an older patch
while the `setup-go` version manifest catches up with an official Go release.
When raising the security floor, update all Go workflows and the pinned
Go builder image in `Dockerfile` together so shipped binaries also receive
the fixes.

## Emergency vulnerability-scan bypass

Use the bypass only when `govulncheck` itself or its live vulnerability database
is unavailable, or when maintainers have documented a confirmed false positive
that blocks an urgent release. Never use it to publish a release with an
unresolved reachable vulnerability.

1. Record the reason and maintainer approval in the release issue or pull
   request, and confirm no other release is in progress.
2. In **Settings → Secrets and variables → Actions → Variables**, set the
   repository variable `ALLOW_VULN_BYPASS_FOR_TAG` to the exact release tag,
   for example `v0.18.4`.
3. Re-run the failed Release workflow for that tag. A different tag, an empty
   value, or any typo keeps the scan enabled.
4. Confirm the verification log contains the explicit bypass warning and retain
   the workflow URL in the incident record.
5. Delete `ALLOW_VULN_BYPASS_FOR_TAG` immediately after the release run
   completes. The tag-scoped value prevents a concurrent release with another
   tag from inheriting the bypass.

Every Go binary retains its compiler version in the standard Go build metadata;
use `go version -m <binary>` when auditing a downloaded release artifact.

## Migration identity after upstream merges

The migration runner records each full filename stem, not only its numeric
prefix. Keep the deployed document/collection filenames unchanged: their
numbers overlap upstream migrations, and renumbering would run their DDL again
on existing installations. The migration lint test allows only those exact
historical fork stems; new migrations use a unique prefix above both histories.

## Collection database compatibility (v0.8.0)

Upgrading from v0.7.7 applies migrations 590–592. The upgrade adds a nullable
`record.parent_id`, builds its index concurrently, and widens the collection
field-type constraint to include Email. It does not rewrite existing record
values or revisions. Existing records become root rows; old clients retain the
flat-list API. Old insert/update SQL remains valid against the new schema.

Run `TestCollectionUpgradePreservesLegacyDataAndRollbackValues` with a test
database before release. It exercises upgrade/retry, old write shapes, nested
records, Email values, rollback and re-upgrade using the real migration files.

Deploy through the normal backup-and-stop-writers procedure above, replacing
all backend writers before enabling the new features. The deployment records
collection/record/field counts in the private backup directory, then verifies
they have not decreased and runs `scripts/check-collection-db-compat.sql`
before recording success. Its JSON result is logged and saved beside the backup.
The check verifies
migrations 590–592 are recorded, `record.parent_id` is nullable UUID, the parent
index is valid, and no live record points at a missing/deleted parent or a
parent in another workspace/table. Check an existing table's values as well as
creating a child row and an Email field through the new backend.

Do not automatically downgrade the database on deployment failure. A schema
rollback preserves rows and cell values and converts Email fields to text, but
dropping `parent_id` loses hierarchy metadata. Restoring the pre-upgrade backup
also discards writes made after that backup; plan recovery explicitly.

## Office preview service

Self-host Compose includes a private `office-preview` Gotenberg container for
`.doc`, `.docx`, `.ppt`, and `.pptx` attachments. Deployment pulls it before
stopping application writers and starts it with the backend. It has no published
port, uses an internal network, receives no database/storage credentials or
volumes, and denies external resources, download-from URLs, and webhooks.
Reserve up to 1 GiB for this service. Standalone backend installations must set
`OFFICE_PREVIEW_URL` to an equivalently isolated internal Gotenberg instance.

After upgrading, open one Word and one PowerPoint attachment with a permitted
account and verify the PDF preview. Conversion accepts inputs up to 20 MiB,
limits output to 50 MiB, and times out after 65 seconds. Password-protected or
invalid files may require download; animations, embedded media, and exact font
fidelity are outside PDF preview support. Original downloads are unchanged.
## Upstream stable release promotion

The section below describes the official `multica-ai/multica` pipeline. This
fork keeps immediate Latest publication (`make_latest: true`) and its required
release/deployment gate with optional macOS publication, as documented above.
The upstream promotion workflow is repository-gated and does not run here.

GoReleaser publishes a public release with `make_latest: false`. Installed stable
clients and CLI entry points that read Latest keep using the previous complete
version while Desktop artifacts are uploading. Homebrew continues to publish
normally because CLI archives are already public; container tags are independent.
The release page and GitHub notifications can show the new release before promotion.

`.github/workflows/promote-release.yml` is the only entry point for changing
Latest. The Linux/Windows Desktop matrix calls it after both builds succeed.
After the manual macOS release has signed, notarized, verified, and uploaded both
architectures, the release-desktop skill dispatches the same workflow:

```bash
gh workflow run promote-release.yml --repo multica-ai/multica --ref main -f tag=vX.Y.Z
```

The workflow uses the reviewed validator from `main`, not executable code from the
requested tag. It serializes promotion globally and only promotes a stable
semantic version newer than the current Latest. Repeating a completed promotion
or finishing an older release after a hotfix leaves Latest unchanged.

The gate checks all six update metadata files (`latest-mac.yml`,
`latest-x64-mac.yml`, `latest.yml`, `latest-arm64.yml`, `latest-linux.yml`, and
`latest-linux-arm64.yml`), their version against the tag, and each referenced
artifact's architecture, upload status, and byte size. It also requires all six
CLI targets in both legacy and versioned archive names plus `checksums.txt`.
macOS update metadata must reference the ZIP; Windows requires EXE and Linux
AppImage. Missing blockmaps do not block promotion. The macOS `afterSign` hook
runs `spctl` and `stapler validate` after notarization and before packaging/upload
for explicit publishing builds. The release skill requires code signing so an
unsigned build cannot skip that hook. These host checks do not run for unsigned
local builds or other platforms. The gate does not download large binaries to
recalculate SHA-512.

Missing or inconsistent assets produce a `waiting` result with a list of blockers
and leave Latest unchanged. This is normal when macOS and CI finish in either
order. The next completed upload path tries again. API/authentication failures
fail the job. Inspect the promotion run result; a successful dispatch only means
the run was queued. If needed, correct the failed upload and dispatch the workflow
again. Do not bypass the gate with a direct `gh release edit --latest`.

Land this workflow on `main` before the first release using `make_latest: false`.
Until promotion succeeds, stable clients stay on the previous version. Existing
clients need no changes to benefit from the release ordering fix; friendly failure
messages and download recovery require the newly shipped Desktop client.

For a faulty release, publish a higher patch version through the same gate.
Do not move Latest backwards: already installed Windows arm64 clients predating
the downgrade guard may install the older binary. Removing `make_latest: false`
reintroduces the incomplete-release window and is not a version rollback.
