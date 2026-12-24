# Strata memory gate

`strata.service` (a local inference server) keeps gigabytes of RAM **and VRAM** resident.
When something else needs that memory — training, a large build, video encoding, another
local model — stop the unit first and bring it back afterwards. This plugin owns that
cycle and, critically, **confirms the restart**: a cold start can take one to three
minutes, so it polls `systemctl show` until `ActiveState=active` instead of trusting the
exit code of `systemctl start`.

## Install

Point **Plugins** > **Add plugin** at this directory (a local bundle). The profile links
the directory rather than copying it, so if you move or delete the checkout, reinstall.
Enabling the bundle activates it for every session in that profile.

Requires Linux with a systemd user instance (the default desktop session provides one).
With `scope: system` the plugin calls plain `systemctl`, which normally needs root; it
passes `--no-ask-password` so a prompt can never hang the call.

## Tools

| Tool | What it does |
| --- | --- |
| `strata_offline_run` | **Recommended.** Stops the unit, runs one shell command, then starts the unit and waits until systemd reports it active — all inside one tool call. The command has **no timeout of its own** and may run for as long as it needs; the call itself declares no tool-call deadline either, so long training or build runs are never cut off. The unit is restored on every path: command failure, non-zero exit, or cancellation. If the unit cannot be stopped, the command is not run. |
| `strata_status` | Read-only: unit state, unit cgroup memory (MiB), host `MemTotal`/`MemAvailable`/`SwapFree`, optional GPU output, and whether the gate is holding the unit stopped. |
| `strata_stop` | `systemctl [--user] stop` and wait until the unit is `inactive`/`failed`. |
| `strata_start` | `systemctl [--user] start` and wait until `ActiveState=active`, then probe `readyUrl`. |

## Important: the gate can cut off its own model

In this profile the default model provider is served by the same unit
(`http://127.0.0.1:8080/v1`). A session that runs on that provider **cannot continue its
turn** while the unit is stopped. That is why `strata_offline_run` exists: the whole
stop → work → start cycle happens before the tool returns, so the model is available
again for the next request. Use `strata_stop` / `strata_start` only from a session whose
model comes from elsewhere, or when you are driving it by hand.

## Local-model sessions only

The guidance is scoped to sessions whose model runs locally: it renders blank unless the
step's model selection runs on a provider route listed in `localProviders` (default
`['strata']`), so a session on any other provider — a hosted API, a different local server —
is never told to use the gate. DSH 0.4 removed the per-step `when` visibility condition from
`tools.register`, so the four tools themselves register for every session and only their
guidance stays local-model scoped. Set `localProviders` to the provider route names you
consider local; an empty list hides the guidance everywhere.

## Configuration

Set in the profile's `cordis.patch.yml` under the `strata-memory-gate` row. The bundle's
own patch pre-fills the setup this plugin was written for — unit `strata.service`, a
readiness URL on port 8080, and the API-key variable name — so **change those three to
yours**, or drop them and let the code defaults apply (`scope: user`, no readiness URL):

```yaml
- id: strata-memory-gate
  name: '@local/strata-memory-gate'
  config:
    service: strata.service      # unit to stop and start
    localProviders: ['strata']   # provider routes whose steps see the gate; [] hides it everywhere
    scope: user                  # user -> `systemctl --user`, system -> `systemctl`
    systemctlPath: systemctl
    shellPath: /bin/bash         # shell used by strata_offline_run
    pollIntervalMs: 2000         # interval between `systemctl show` confirmations
    startTimeoutMs: 420000       # how long to wait for ActiveState=active
                                 # on the machine this was developed on,
                                 # `systemctl --user start strata.service` blocked ~280s,
                                 # so leave generous headroom above your own cold start
    stopTimeoutMs: 90000         # how long to wait for the unit to go inactive
    readyUrl: http://127.0.0.1:8080/v1/models   # polled after active; '' disables it
    readyAuthorizationEnv: STRATA_API_KEY  # env var whose value is sent as a bearer token (never logged)
    readyTimeoutMs: 300000       # how long to keep probing readyUrl
    gpuCommand: ''               # e.g. `nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits`
    autoResumeMs: 0              # safety net: restore the unit after this long; 0 = off
    announce: true               # add the short model-facing guidance section
```

`autoResumeMs` is off by default on purpose: an automatic restart during a legitimately
long memory-heavy run would steal the memory back and can OOM that run. Arm it when you
would rather risk an early restart than leave the unit stopped.

Readiness counts as answered on any HTTP status below 500: a `401` proves the endpoint is
listening again. Point `readyAuthorizationEnv` at a variable that really holds the key
(made visible to the `dsh` process) if you want the probe to demand a `2xx`, which also
proves the model itself is served.

The plugin also restores the unit when it is unloaded or disabled after having stopped
it, using `systemctl start --no-block` so teardown never waits on a cold start.

## Development

```sh
node test/test.mjs
```

Runs the whole gate against `test/fake-systemctl.sh`, a scripted unit that reports
`activating` before `active`, never touching a real service. It checks that `active` is
confirmed by polling rather than by the exit code of `systemctl start`; that the unit is
restored after a failing command, a cancellation, and a failed start (which reports
`CRITICAL` instead of hanging); the `autoResumeMs` safety net; the restore on plugin
unload; a missing unit; and that every tool result matches its declared output schema.

The `files` array in `package.json` is only used by npm packaging; a locally installed
bundle links the directory as it is.

## Notes

- Tool output is a single JSON object that matches the tool's declared output schema, so
  the exact systemd properties (`ActiveState`, `SubState`, `Result`, `ExecMainStatus`) are
  available when something goes wrong.
- Because the command is never timed out, a hung command also holds the unit stopped.
  Cancelling the tool call (steering or stopping the run) kills the command and still
  restores the unit — that is the intended escape hatch.
- If a restore genuinely fails, `strata_offline_run` says so loudly
  (`CRITICAL: ... was NOT restored`) and names the command to run by hand.
- The plugin imports nothing but `node:*`, so a locally installed bundle needs no
  dependencies.

---

## 日本語

`strata.service` が占有する RAM/VRAM を、メモリを多く使う作業の間だけ解放して戻すプラグインです。
起動は 1〜3 分かかることがあるため、`systemctl start` の終了コードではなく
`systemctl show` を polling して **`ActiveState=active` を確認してから** 完了とみなします。

- `strata_offline_run`（推奨）: 停止 → コマンド実行 → 起動確認までを 1 回のツール呼び出しで完結させます。
  コマンド自体にはタイムアウトがなく、失敗・キャンセルでも必ず起動しに戻るため、停止しっぱなしになりません。
- `strata_status`: 単位の状態、単位のメモリ (MiB)、ホストのメモリ、停止中の時間を報告（読み取りのみ）。
- `strata_stop` / `strata_start`: 手動ペア。Strata をプロバイダとして使っているセッションで
  `strata_stop` を使うと、そのセッション自身の次の推論が失敗します。別プロバイダのセッションか、
  手動運用でのみ使ってください。
- `autoResumeMs`（既定 0 = 無効）: 再開忘れを拾う安全装置。長い作業中に先に復帰されると困る場合は
  無効のままにしてください。

**ローカルモデルのセッション限定**: ガイドは、ステップのモデル選択が `localProviders`
（既定 `['strata']`）内のプロバイダルートで動く場合にのみ表示されます。DSH 0.4 で
`tools.register` のステップ単位の `when` 条件が削除されたため、4 つのツール自体はすべての
セッションに登録され、ローカルモデル限定なのはガイドのみです。他のプロバイダ（ホスト型 API など）
のセッションではプラグインは無効のままです。

設定は `cordis.patch.yml` の `strata-memory-gate` 行に書きます（上記の英語セクションの表を参照）。
