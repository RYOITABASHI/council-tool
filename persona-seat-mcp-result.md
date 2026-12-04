# 人格席 MCP 結果

内部7席・P ラウンド・MCP の自動実行を `feat/persona-seat-mcp` に実装。VM の公式 MCP SDK と検証用 CLI で人格席つき会議を承認まで確認した。実モデルでの回答生成は VM の実行・接続制約で未達。指定の親ディレクトリは読み取り専用のため、本ファイルは作業コピー直下に保存した。

## 着手

feat/persona-seat-mcp の作業コピーで、登録・core・MCP を並列分担。

## 環境確認

- 指定の親ディレクトリへの書き込みは読み取り専用エラー。フェーズ記録は作業コピー直下の本ファイルに保存。
- 実装は既存設計に沿い、レジストリ、core の P ラウンドと集約境界、MCP と既存 CLI runner の配線を並列で進める。
- Node.js v24.22.1。VM の Claude Code と Codex CLI はログイン済みと表示。
- `npm ci` は esbuild の postinstall で EPERM。`npm ci --ignore-scripts --offline` で lockfile の依存をインストール済み。

## MCP 実証の構成

公式 TypeScript MCP SDK の `Client` と `StdioClientTransport` でビルド済み stdio サーバーを子プロセスとして起動する。会議ストアは実証専用の一時ディレクトリを使用する。作成 → 実行 → 状態ポーリング → 集約パケット取得の順に、各段階を MCP ツールで通す。

## 人格レジストリ実装

内部7席（`jobs`、`ochiai`、`shimizu`、`kojima`、`narita`、`goroman`、`toyota`）を `personas/` に登録。指定の28ファイルと Jobs のライセンスは原本とバイト一致。明示的な盲点文を FIDELITY に基づき記載し、豊田席の「コモングラウンド」設計思想への限定を保持。レジストリ単体テスト2件通過。

## VM のモデル CLI 事前確認

- Claude Code のログイン状態は `loggedIn: true`。短文推論は35秒でタイムアウトし、応答なし。
- Codex CLI のログイン状態は ChatGPT。短文推論の初期化で `Read-only file system (os error 30)`。
- 既存のログイン状態を利用して確認しており、秘密値の取得・転記は行っていない。

## core 実装

通常席の R0、視点席・反証役の P、通常席の R1 以降を分けた。P に投票クオーラムを適用せず、状態に席クラス・人格 ID と視点席の回答を記録する。議長 runner が参照する集約用パケットを core で選別し、集約の参照と受領集計にも同じ境界を適用する。core の新規回帰ケースは対象実行で通過。

## MCP 配線と VM 実証

- `council.create_meeting` で `persona_id` と `seat_class` を受け付ける。MCP サーバーが既存の runner を起動し、`council.get_state` が runner の進捗と `perspective_contributions` を返す。
- 会議用前文、検証・適用範囲の注記、人格本文と事例・話法資料を P 席のプロンプト先頭に注入する。議長ゲートと集約の入力は core の同じ境界で選別する。
- VM の公式 MCP TypeScript SDK クライアントから、ビルド済みサーバーと stdio で接続。Node の子プロセス標準入力がこの実行環境では早期に閉じたため、実証では Python の OS パイプ中継を使用した。
- 決定的な検証用 CLI 子プロセスで、`jobs` の視点席 `product` と通常席 `analyst` の会議 `b6de7499-b473-4db1-b9a7-00914de230ba` を作成、実行、状態取得。R0・P・R1 が凍結し `AWAITING_APPROVAL` に遷移。P 回答のパケット ID は `dfa04816-690d-412b-b8b6-fdb788fde2e4`。本文は「PERSPECTIVE_VM_MARKER 検索に来る理由を先に一つ選ぶ。」。
- 検証用 CLI が集約プロンプト内の通常席マーカーの存在と視点席マーカーの不在を検査。MCP の `get_packets` で集約パケットを取得した。MCP の回帰テストでも議長ゲート・集約の入力を検査した。
- 実モデル推論用の短文テストでは Claude Code の応答が得られず、Codex はローカル書き込み制約で初期化に失敗。API ホストへの到達確認も VM の egress proxy に接続できず失敗した。必要なのは既存ログインが利用できる実行環境とモデルサービスへの到達性で、秘密値の取得を必要とする工程は発生していない。

通常会議との状態互換性を確認した最終ビルドで再実行した検証用 CLI 会議 `5192b083-e278-4837-bfbf-4baed7caf809` では、同じ境界を確認した後、MCP の `approve` と `get_state` まで通して `APPROVED` を確認した。視点席の回答パケット ID は `ca022290-0b72-44e0-b037-4be873826ac4`。

実 Claude Code を使った MCP 会議も作成・開始・状態取得を通した。CLI 呼び出しを25秒に制限した実証では、席の応答が生成されず、議長ゲート呼び出しもタイムアウトして `interrupted` になった。実モデルで人格席の回答が記録されるところまでが残課題。

## オーナー環境での stdio 接続

依存関係とビルドを準備する。以下の `REPO` はオーナー側の作業コピーに設定する。Node.js 24 で確認した。Claude Code を議長と2席で使う例では、同じ OS ユーザーで `claude` が PATH にあり、既存ログインで `claude -p` を実行できることが前提。

```bash
REPO="$HOME/workspace/council-tool/work-persona-mcp"
cd "$REPO"
npm ci
npm run build
claude mcp add council-persona --transport stdio --scope local \
  --env COUNCIL_PRINCIPAL=operator \
  --env COUNCIL_HUMAN_PRINCIPALS=operator \
  --env "COUNCIL_HOME=$HOME/.council-tool-persona" \
  --env COUNCIL_CHAIR_DRIVER=claude \
  -- "$(command -v node)" "$REPO/dist/mcp/server.js"
```

他の MCP クライアントでは、コマンドに Node の絶対パス、引数に `$REPO/dist/mcp/server.js` の展開済み絶対パス、環境変数に上記4項目を指定する。起動必須は `COUNCIL_PRINCIPAL`。作成・実行では同じ ID を `COUNCIL_HUMAN_PRINCIPALS` に登録する。 `COUNCIL_HOME` は専用保存先を推奨し、省略時は `~/.council-tool`。同じ保存先を使えば再接続後も会議状態を参照できる。 `COUNCIL_CHAIR_DRIVER` は `codex` が既定で、例のように `claude` に変更可能。席のドライバは `role` の `claude-code-cli` または `codex-cli` で選ぶ。 `COUNCIL_PERSONAS_DIR` を省略すると作業コピーの `personas/` を読む。

1. `council.create_meeting` を呼ぶ。

```json
{
  "topic": "議事録検索ツールの試験導入を1チームに絞るべきか。最小の検証を一つ挙げてください。",
  "chair": {"principal": "operator"},
  "seats": [
    {"seat_id": "analyst", "principal": "agent:analyst", "connection": "cli", "role": "claude-code-cli", "driver_principals": ["operator"]},
    {"seat_id": "product", "principal": "agent:product", "connection": "cli", "role": "claude-code-cli", "driver_principals": ["operator"], "persona_id": "jobs", "seat_class": "perspective"}
  ]
}
```

2. 返された `meeting_id` を使い、`council.run_meeting` に `{"meeting_id":"返されたID"}` を渡す。
3. 同じ引数で `council.get_state` をポーリングする。 `runner.phase` が `awaiting_approval` になったら `perspective_contributions` で `product`、`jobs`、`perspective`、`P`、回答本文とパケット ID を確認する。 `interrupted` の場合は `runner.detail` を参照し、実行環境を復旧してから `run_meeting` で再開できる。
4. 集約パケットは `council.get_packets` に `{"meeting_id":"返されたID","caller_seat_id":"chair","view":"oversight"}` を渡して取得する。承認まで進める場合は `council.approve` に `{"meeting_id":"返されたID","decision":"approve"}` を渡す。

## 変更パス

- `personas/manifest.json` と `personas/{jobs,ochiai,shimizu,kojima,narita,goroman,toyota}/{SKILL.md,FIDELITY.md,references/casebook.md,references/voice.md}`
- `personas/jobs/LICENSE`
- `src/core/{context-bundle,index,meeting,model,personas,synthesis,types,validation,views}.ts`
- `src/drivers/index.ts`、`src/http/host-runner.ts`、`src/mcp/{server,tools}.ts`
- `test/{core,login-launchers,mcp,personas}.test.ts`。既存のログインランチャーテストは作業コピー内の同梱アセットを参照するようパスを修正した。

## 接続コマンドの確認

上記の `claude mcp add` は別の一時設定ディレクトリで実行し、ローカル登録に成功。VM 上の `claude mcp list` は Node の直接起動・Python 中継付きの両方で `CONNECTION_CLOSED`。VM の接続・完走記録は公式 MCP SDK クライアントのもの。オーナー環境の Claude Code での接続と実推論は未確認。

## 回帰確認

- `npm run build` および `git diff --check` は成功。
- 全体実行の結果から、MCP が管理していない既存の通常会議では従来の HTTP と MCP の状態形式が一致するよう修正。修正後の HTTP テスト47件は通過。
- 永続ストアの2スイートは合計329件通過。別実行でその他バックエンド262件が通過、1件スキップ。
- ルートの Vitest は既存の `node:test` ファイルを収集して `No test suite found` になる。 `node app/scripts/navigation-gate.test.mjs` では同ファイルの3件が通過。

バックエンド20ファイルの一括実行は591件通過・1件スキップ。Vitest のワーカー通信 `onTaskUpdate` タイムアウトが1件あり、コマンドの終了コードは1。以下の分割再実行は全て終了コード0で、同じ591件通過・1件スキップを確認。

```bash
npm test -- --pool=threads --maxWorkers=1 test/store-presence.test.ts
npm test -- --pool=threads --maxWorkers=1 test/store-link-port.test.ts
npm test -- --maxWorkers=1 --exclude 'app/**' --exclude 'test/store-link-port.test.ts' --exclude 'test/store-presence.test.ts'
node app/scripts/navigation-gate.test.mjs
```

## 残課題と作業状態

- 既存ログインでモデルサービスにアクセスできる環境で新しい会議を1回作成し、実モデルからの P 回答が MCP 状態に記録されることを確認する。実証用 CLI によって stdio 配線と集約境界は確認済み。
- 変更は指定ブランチの作業コピーに保存。管理環境では `.git` が読み取り専用で、コミットは未実施。push、PR、マージは未実施。

## 実モデル実証（ライン側で追加実施・2026-12-04 09:26–09:34）

席のサンドボックスでは届かなかった実モデル実行を、ライン側の通常環境で同じ手順のまま実施し、完了条件を満たした。

- 構成：公式 MCP SDK クライアント（stdio）→ ビルド済みサーバー。議長 Codex、通常席 analyst=Codex、人格席 product=Claude（persona_id: ochiai、seat_class: perspective）。会議 360647b9-e9f9-4d6b-93be-8aa7a9668eb4。
- 初回試行の失敗と対処：人格席が execution_error で waive された。理由は「CLI executable not found: claude」——サーバー子プロセスの PATH に CLI の配置先が含まれていなかった。PATH を通して再実行し解消（製品側の欠陥ではなく実証ハーネス側の環境設定）。
- 結果：R0→P→R1→ゲート→集約→awaiting_approval→approve→**APPROVED**。
- P 回答が状態に記録された（packet a57e363d-94c1-429c-af67-b4e2e2ba6ea1）。実モデル（Claude）が生成した落合視点の回答で、冒頭に「本人ではなく公開言動から抽出した視点であり、投票・決定には参加しない」旨の明示、実席案への前提批判、新しい選択肢、「検証可能な主張／元資料／未検証の仮説」の区別、盲点の自己申告を含む——設計 §C の視点席の振る舞いどおり。
- 集約の境界：集約本文に P 回答の文面は含まれていないことを確認（視点席パケットは集約入力から除外。実席が R1 で論点を取り込む経路は設計どおり別）。
- 変更はライン側でローカルコミット済み（85b9596、feat/persona-seat-mcp）。リモートへの push はライン側で実施する。
