# Tests without installing the plugin

Use Node 20.6 or later. No npm dependencies or running Orca application are required:

```bash
npm test
```

The runner fetches four **official Orca test SDK bundles** from the commit pinned in
`orca-test-sdk.lock.json`. It verifies their byte lengths and SHA-256 hashes before
loading them, and caches them in the ignored `.orca/sdk/` directory. Cached files
are verified on every run. It does not install or enable the plugin in Orca.

After the first successful download, tests can run with network access disabled:

```bash
npm run test:offline
```

To run selected files:

```bash
npm test -- --offline src/worker.test.ts src/panel.test.tsx
```

These are the upstream `orca/testing` mock host, real worker API, declarative panel
runtime, tree validator, and TypeScript/TSX loader used by `orca plugin test`.
The test kit is not reimplemented here. Its source and generated bundles are at:

https://github.com/stablyai/orca/tree/a1c81c6a5077af58db2456a017692cb4d9d6601d/resources/plugins/declarative

This verifies the tested state transitions, worker requests, and panel interactions
against that SDK. It does **not** validate a real desktop's tab navigation, CLI
compatibility, notifications, or the installed host version. Run the actual Orca
validation commands in an appropriate Orca development environment as a separate
integration gate:

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

Updating the test SDK is an explicit review step: choose an upstream commit, inspect
its changes, and update the four expected hashes together. Do not replace integrity
failures with an unpinned download.
