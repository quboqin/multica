# Private renderer integration

Run the current checkout's managed API and a second instance of the same built
API on another loopback port, with the same isolated database and JWT config.
Both must point `PLANTUML_URL` at one private Compose renderer. Do not start an
agent daemon. Stop both API instances before DB package tests.

```bash
PLANTUML_SECOND_API_URL=http://localhost:18125 pnpm exec playwright test --config playwright.renderers.config.ts
```

This suite checks distinct `/health` PIDs and matching build identities, uses
`TestApiClient` to create/clean fixture data, and exercises authenticated requests
through both actual routers. It does not substitute two handlers in one process.
The fixture's 200-node/1600-edge graph must hit the renderer deadline; unexpectedly
fast rendering fails the test instead of silently removing saturation coverage.

For direct renderer process cleanup and SANDBOX checks, run:

```bash
MULTICA_PLANTUML_TEST_URL=http://172.21.0.2:8080 MULTICA_PLANTUML_TEST_CONTAINER=magi77-render-renderer-1 node --test scripts/plantuml-renderer.test.mjs
```

Use the actual private container IP/name. This opt-in test verifies the PNG,
syntax/include errors, source limit, shared slot, hard deadline, absence of Java
children/Graphviz after the response, and successful recovery. Default script
tests validate Compose/deployment wiring without starting Docker. Both suites
use only synthetic source and never run a real agent.
