# Worker Pi runtime

The generation worker runs the published Pi CLI pinned in this directory. Its
dependency tree is installed at `/opt/pi-engine` in the worker image. The workspace
Pi packages continue to provide the worker's RPC client and TypeScript types.

`WORKER_PI_CLI_PATH` controls the worker path in both Compose deployments.
`PI_CLI_PATH` in the Compose environment file controls the API image's workspace CLI.
Changing the shared setting therefore leaves the worker's published runtime selected.

Install dependencies locally with lifecycle scripts disabled.

```sh
npm ci --prefix deploy/pi-engine --ignore-scripts
```

Run the local-only worker RPC smoke check after installing the runtime. It uses a
temporary faux OpenAI streaming endpoint and sends no provider credentials.

```sh
PI_ENGINE_EXPECTED_VERSION=1.11.0 node scripts/check-worker-pi-engine.mjs \
  deploy/pi-engine/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js
```

After changing the manifest, refresh its lockfile with
`npm install --prefix deploy/pi-engine --package-lock-only --ignore-scripts`.

The 1.11.0 runtime uses Undici 8.12.4. Its
[release notes](https://github.com/nodejs/undici/releases/tag/v8.12.4) were reviewed.
Changes to redirect credential handling, cache validation, HTTP/2 errors, and fetch
abort propagation can affect provider requests. The worker uses explicit provider
URLs without a shared response cache. Local OpenAI-compatible streaming and tool
calls are covered by the runtime smoke check. External provider compatibility
still depends on the provider's implementation.

Pi 1.11.0 also changes `cacheWarming` from `streaming` to `idle`. Eligible
providers may receive cost-aware cache refresh requests for up to 30 minutes
between agent runs. This follows the published runtime default.
