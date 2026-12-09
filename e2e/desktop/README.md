# Isolated Electron document tests

These opt-in Linux tests run the built product main process, preload and renderer against the checkout's local test API. They do not use a browser page in place of Electron. Use an available X display (or Xvfb). The ordinary Playwright configuration excludes this directory.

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

Test output includes a trace and failure screenshot in `.artifacts/desktop/results` (override with `DESKTOP_E2E_OUTPUT_DIR` to retain separate attempts); the attached profile path locates main-process and child-process logs. These tests cover the scenarios named in the specs, not installer, updater, OS integration, native mobile or complete cross-platform acceptance. Run production builds and platform acceptance separately.

The full suite includes private PlantUML rendering and DOCX/PDF/ZIP exports. Start checkout-owned converters with the pinned configuration in `docker-compose.selfhost.yml`, verify their internal health endpoints, and provide `PLANTUML_URL` and `OFFICE_PREVIEW_URL` to both the API and test command. The export test fails when either URL is missing; it does not silently skip conversion. Keep converters private and stop only the instances created for the test. Download verification listens to Electron’s native `will-download` completion, and printing uses the product window’s `printToPDF`. Preserve the resulting files for text, image and resource-hash checks.
