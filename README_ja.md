# Strata メモリゲート

`strata.service`（ローカル推論サーバー）は数 GB の RAM **と VRAM** を常駐させます。他の何か—トレーニング、大きなビルド、動画エンコード、別のローカルモデル—がそのメモリを必要にするときは、先にユニットを停止し、後で戻します。このプラグインはそのサイクルを所有し、そして重要なことに、**再起動の確認**を行います: 起動は 1〜3 分かかることがあるため、`systemctl start` の終了コードではなく `systemctl show` を polling して **`ActiveState=active` を確認してから** 完了とみなします。

## インストール

**Plugins** > **Add plugin** をこのディレクトリ（ローカルバンドル）へ向けます。プロファイルはディレクトリをコピーせずリンクするため、チェックアウトを移動・削除した場合は再インストールしてください。バンドルを有効にすると、そのプロファイルのすべてのセッションで有効になります。

systemd のユーザーインスタンスがある Linux が必要です（標準的なデスクトップセッションが提供します）。`scope: system` のときプラグインは素の `systemctl` を呼び出し、通常は root が必要です。プロンプトで呼び出しがハングしないよう `--no-ask-password` を渡します。

## ツール

| ツール | すること |
| --- | --- |
| `strata_offline_run` | **推奨。** ユニットを停止し、1 つのシェルコマンドを実行し、ユニットを起動して systemd が active と報告するまで待つ—すべて 1 回のツール呼び出しの中で。コマンドは**自身のタイムアウトを持たず**必要なだけ実行できます。呼び出し自体もツール呼び出しの締切を宣言しないため、長いトレーニングやビルドが途中で切れません。ユニットはすべての経路で戻されます: コマンドの失敗、非ゼロ終了、キャンセル。ユニットを停止できない場合、コマンドは実行されません。 |
| `strata_status` | 読み取り専用: ユニットの状態、ユニットの cgroup メモリ (MiB)、ホストの `MemTotal`/`MemAvailable`/`SwapFree`、任意の GPU 出力、ゲートがユニットを停止中に保っているか。 |
| `strata_stop` | `systemctl [--user] stop` してユニットが `inactive`/`failed` になるまで待つ。 |
| `strata_start` | `systemctl [--user] start` して `ActiveState=active` になるまで待ち、その後 `readyUrl` をプローブする。 |

## 重要: ゲートは自分自身のモデルを遮断しうる

このプロファイルでは既定のモデルプロバイダが同じユニットで提供されます（`http://127.0.0.1:8080/v1`）。そのプロバイダで動くセッションは、ユニットが停止している間**自分のターンを続けられません**。それが `strata_offline_run` の存在理由です: 停止 → 作業 → 起動のサイクル全体がツールが戻る前に起こるため、次のリクエストにはモデルが再び利用可能になります。`strata_stop` / `strata_start` は、モデルが別のところから来るセッションか、手動で操作しているときだけ使ってください。

## ローカルモデルのセッション限定

このガイドはローカルで動くモデルを持つセッションに限定されます: ステップのモデル選択が `localProviders`（既定 `['strata']`）内のプロバイダルートで動かない限りブランクで描画されるため、他のプロバイダ—ホスティング型 API、別のローカルサーバー—のセッションにはゲートを使うよう伝えられません。DSH 0.4 は `tools.register` のステップ単位の `when` 可視性条件を削除したため、4 つのツール自体はすべてのセッションに登録され、ブランクになるのはガイドのみです。ローカルとみなすプロバイダルート名を `localProviders` に設定してください。空の一覧はすべての場所でガイドを隠します。

## 設定

プロファイルの `cordis.patch.yml` の `strata-memory-gate` 行に設定します。バンドル自身のパッチは、このプラグインが書かれたときのセットアップ—ユニット `strata.service`、ポート 8080 の準備完了 URL、API キーの変数名—を事前入力しているため、**これら 3 つを自分のものに変える**か、削除してコードの既定値（`scope: user`、準備完了 URL なし）を適用してください:

```yaml
- id: strata-memory-gate
  name: '@local/strata-memory-gate'
  config:
    service: strata.service      # 停止して起動するユニット
    localProviders: ['strata']   # ゲートが表示されるプロバイダルート。[] はどこでも非表示
    scope: user                  # user -> `systemctl --user`、system -> `systemctl`
    systemctlPath: systemctl
    shellPath: /bin/bash         # strata_offline_run が使うシェル
    pollIntervalMs: 2000         # `systemctl show` 確認の間隔
    startTimeoutMs: 420000       # ActiveState=active を待つ時間
                                 # 開発したマシンでは `systemctl --user start strata.service`
                                 # が約 280 秒ブロックしたため、自分のコールドスタートより
                                 # 余裕を持たせてください
    stopTimeoutMs: 90000         # ユニットが inactive になるのを待つ時間
    readyUrl: http://127.0.0.1:8080/v1/models   # active 後にポーリング。'' で無効
    readyAuthorizationEnv: STRATA_API_KEY  # ベアラーとして送られる値を持つ環境変数（ログには出さない）
    readyTimeoutMs: 300000       # readyUrl を probe し続ける時間
    gpuCommand: ''               # 例: `nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits`
    autoResumeMs: 0              # 安全装置: この時間後にユニットを戻す。0 = 無効
    announce: true               # モデル向けの短いガイドセクションを追加
```

`autoResumeMs` は意図的に既定でオフです: 正当に長いメモリ集約実行の最中の自動再起動はメモリを奪い戻し、その実行を OOM させしうる。ユニットを停止したままにするより早期再起動のリスクを取りたいときにのみ有効にしてください。

準備完了は 500 未満の HTTP ステータスで応答ありと数えます: `401` はエンドポイントが再びリッスンしていることの証明です。プローブに `2xx` を要求したいなら（それはモデル自体が提供されていることの証明もする）`readyAuthorizationEnv` を実際にキーを保持する変数（`dsh` プロセスに見えるもの）に向けてください。

プラグインは、停止した後にアンロードまたは無効化されるときもユニットを戻します。その際 `systemctl start --no-block` を使うため、ティールダウンがコールドスタートを待つことはありません。

## 開発

```sh
node test/test.mjs
```

`test/fake-systemctl.sh`—`active` の前に `activating` を報告するスクリプトされたユニット—に対してゲート全体を実行し、実サービスには一切触れません。`active` が `systemctl start` の終了コードではなく polling で確認されること、失敗したコマンド・キャンセル・失敗した起動（ハングの代わりに `CRITICAL` と報告）の後にユニットが戻されること、`autoResumeMs` の安全装置、プラグインアンロード時の復元、ユニットの欠如、すべてのツール結果が宣言された出力スキーマと一致することを確認します。

`package.json` の `files` 配列は npm パッケージングでのみ使われます。ローカルにインストールされたバンドルはディレクトリをそのままリンクします。

## 注記

- ツールの出力は宣言された出力スキーマに一致する単一の JSON オブジェクトで、問題が起きたときは正確な systemd プロパティ（`ActiveState`、`SubState`、`Result`、`ExecMainStatus`）が利用可能です。
- コマンドはタイムアウトされないため、ハングしたコマンドはユニットを停止したままにします。ツール呼び出しのキャンセル（ステアリングや実行の停止）はコマンドを kill し、それでもユニットを戻します—これが意図された脱出ハッチです。
- 復元が本当に失敗した場合、`strata_offline_run` は大きく報告します（`CRITICAL: ... was NOT restored`）し、手動で実行すべきコマンドを名指しします。
- プラグインは `node:*` 以外をインポートしないため、ローカルにインストールされたバンドルは依存関係不要です。