# Strata memory gate (HTTP API)

This plugin unloads a model served by Strata through Strata's HTTP control API,
runs an optional memory-heavy command, and loads the model again. It does **not**
require `systemctl`, a systemd unit, or a model name. The same tools work for any
model/provider in a session.

The server must provide `/health` and `/unload` + `/load` (the `/v1/unload` and
`/v1/load` aliases are also tried). The API key, when required, is re-resolved on
every request through DSH's credential store first and then the host environment;
it is never cached across operations or included in tool output.

## Install

Point **Plugins** > **Add plugin** at this directory (a local bundle). The profile
links the directory rather than copying it, so reinstall if you move or delete the
checkout. Enabling the bundle activates it for every session in that profile.

## Tools

| Tool | What it does |
| --- | --- |
| `strata_offline_run` | **Recommended.** Calls `POST /unload?wait=1`, runs one shell command, then calls `POST /load` and polls `/health` until `loaded=true`. The command has **no timeout of its own** and may run as long as needed. The model is restored after command failure, non-zero exit, or cancellation. If restoration fails, the result says `CRITICAL`. |
| `strata_status` | Read-only `GET /health`, plus host `MemTotal`/`MemAvailable`/`SwapFree`, optional GPU output, and whether this gate has unloaded the model. |
| `strata_stop` | Calls the HTTP unload endpoint and waits for `/health` to confirm `loaded=false`; leaves the model unloaded until `strata_start`. |
| `strata_start` | Calls the HTTP load endpoint and waits for `/health` to confirm `loaded=true`. |

If the current session itself uses this Strata server, its inference is interrupted
while the model is unloaded. `strata_offline_run` keeps the whole unload → work →
load cycle inside one tool call so the model is available again for the next request.

## Configuration

Set the row in the profile's `cordis.patch.yml`:

```yaml
- id: strata-memory-gate
  name: '@local/strata-memory-gate'
  config:
    baseUrl: http://127.0.0.1:8080       # HTTP origin, without /v1 or a path
    apiKeyEnv: STRATA_API_KEY            # credential-store ref, then env var; '' disables auth
    shellPath: /bin/bash                 # shell used by strata_offline_run
    pollIntervalMs: 1000                 # interval between /health checks
    unloadTimeoutMs: 300000              # unload request/confirmation budget
    loadTimeoutMs: 420000                # load request/confirmation budget
    requestTimeoutMs: 15000              # timeout for ordinary HTTP probes
    gpuCommand: ''                       # optional nvidia-smi-style status command
    autoResumeMs: 0                      # optional automatic HTTP load safety net; 0 = off
    announce: true                       # add the short model-facing guidance section
```

`baseUrl` must be an HTTP(S) origin without a path, query, or embedded credentials.
The old `readyUrl` and `readyAuthorizationEnv` names are accepted as aliases for
migration; old systemd-only fields are ignored. `autoResumeMs` is intentionally off
by default: an early automatic load can take memory back from a long-running job and
cause an OOM.

## Development

```sh
node test/test.mjs
```

The tests start a fake Strata HTTP server on an ephemeral localhost port and never
touch a real model or systemd. They cover status schemas, arbitrary providers, HTTP
unload/load, delayed readiness, failing commands, cancellation, failed loads,
ambiguous unload confirmation, invalid health payloads, manual stop/start, the
watchdog, plugin disposal, busy responses, unavailable servers, credential-store
authentication and rotation, and other authentication errors. API keys are checked
not to appear in output.

The plugin imports only Node built-ins and has no package dependencies.
