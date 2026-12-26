# Strata メモリゲート（HTTP API）

このプラグインは、StrataのHTTPコントロールAPIを使ってモデルをアンロードし、
メモリを多く使うコマンドを実行してから、モデルを再読み込みします。**systemctl、
systemdユニット、モデル名は不要**です。セッションのモデルやプロバイダに関係なく、
同じ4つのツールを使えます。

サーバーには `/health` と `/unload` + `/load` が必要です（`/v1/unload`、
`/v1/load` のエイリアスも試します）。APIキーが必要な場合は、リクエストごとに
DSHの資格情報ストアを優先し、ホスト環境変数をフォールバックとして使います。
操作間でキャッシュせず、ツール出力にも含めません。

## インストール

**Plugins** > **Add plugin** をこのディレクトリ（ローカルバンドル）へ向けます。
プロファイルはディレクトリをリンクするため、チェックアウトを移動・削除した場合は
再インストールしてください。有効化すると、そのプロファイルのすべてのセッションで
使えます。

## ツール

| ツール | すること |
| --- | --- |
| `strata_offline_run` | **推奨。** `POST /unload?wait=1`でアンロードし、1つのシェルコマンドを実行してから `POST /load`を呼び、`/health`が `loaded=true`になるまで確認します。コマンドに独自のタイムアウトはなく、失敗・非ゼロ終了・キャンセル後もモデルを復帰させます。復帰に失敗した場合は `CRITICAL`と報告します。 |
| `strata_status` | 読み取り専用の `GET /health`、ホストの `MemTotal`/`MemAvailable`/`SwapFree`、任意のGPU出力、ゲートがアンロード中かどうかを報告します。 |
| `strata_stop` | HTTPアンロードを実行し、`/health`が `loaded=false`になるまで待ちます。`strata_start`までアンロードしたままにします。 |
| `strata_start` | HTTPでの再読み込みを実行し、`/health`が `loaded=true`になるまで待ちます。 |

このセッション自身がこのStrataサーバーを使っている場合、モデルがアンロード中の
間は推論を続けられません。`strata_offline_run`は一連の処理を1回のツール呼び出しに
まとめて、次のリクエスト前にモデルを復帰させます。

## 設定

プロファイルの `cordis.patch.yml`に次の行を設定します。

```yaml
- id: strata-memory-gate
  name: '@local/strata-memory-gate'
  config:
    baseUrl: http://127.0.0.1:8080       # /v1やパスを含まないHTTPのオリジン
    apiKeyEnv: STRATA_API_KEY            # 資格情報ストアのref、なければ環境変数。''で認証無効
    shellPath: /bin/bash                 # strata_offline_runで使うシェル
    pollIntervalMs: 1000                 # /health確認の間隔
    unloadTimeoutMs: 300000              # アンロードと確認の待機時間
    loadTimeoutMs: 420000                # 再読み込みと確認の待機時間
    requestTimeoutMs: 15000              # 通常のHTTP確認のタイムアウト
    gpuCommand: ''                       # 任意のnvidia-smi形式の状態取得コマンド
    autoResumeMs: 0                      # 任意のHTTP再読み込みの安全装置。0で無効
    announce: true                       # モデル向けの短い案内を追加
```

`baseUrl`はパス、クエリ、埋め込み認証情報を含まないHTTP(S)のオリジンにしてください。
旧設定の `readyUrl`と `readyAuthorizationEnv`は移行用エイリアスとして使えます。
旧来のsystemd専用フィールドは無視されます。`autoResumeMs`は既定でオフです。
長時間の作業中に早く再読み込みすると、メモリを奪い戻してOOMを起こし得ます。

## 開発

```sh
node test/test.mjs
```

テストはエフェメラルなlocalhostポートで偽のStrata HTTPサーバーを起動し、実のモデルや
systemdには触れません。状態スキーマ、任意のプロバイダ、HTTPアンロード/再読み込み、
遅延した準備完了、コマンド失敗、キャンセル、読み込み失敗、未確認のunload、不正な
health応答、手動停止/起動、ウォッチドッグ、プラグイン破棄、busy応答、サーバーが
利用できない場合、資格情報ストアを使う認証とキー回転、その他の認証エラーを確認します。
APIキーが出力に現れないことも確認します。

プラグインはNodeの標準モジュールだけを使い、パッケージ依存関係はありません。
