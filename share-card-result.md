# 合議カード 実装結果

## 着手

指定の親ディレクトリは読み取り専用のため、作業コピー直下に記録する。作業ブランチは `feat/share-card`、前段は `85b9596`。core と MCP を並列分隊で担当し、統合・実証はこの作業コピーから行う。

## 準備

- `npm ci --ignore-scripts --offline` で lockfile の依存を導入。Node.js v24.22.1。
- 前段と同じ公式 MCP SDK の stdio クライアントから、独立した一時ストアと決定的な検証用 CLI を使って人格席つき会議を作成する。既存のソーク対象・会議ストアは使用しない。
- Git インデックスのロック取得は読み取り専用エラー。ブランチへのコミットはこの環境の権限上実行できない。

## 実装とレビュー

- core に `get_share_card` を追加。会議関係者の既存の集約閲覧権限を適用し、完了状態と集約パケットの整合性を確認してから JSON に必要な項目を抽出する。
- MCP は `council.get_share_card` を読み取り専用ツールとして公開する。引数は `meeting_id` のみ。明示呼び出し時に構造化 JSON を返す。
- 回答本文を受け渡さず、参加した人格席に「視点提示」を付ける。P と指名ラウンドを含め、実際に開いたラウンドを数える。
- 独立レビューを実施。承認済みと却下済みの結論が区別できるよう、レビューで指摘された完了状態の曖昧さを `meeting_state` で解消する。

## MCP クライアント実証

公式 MCP SDK の `Client` と `StdioClientTransport` で、ビルド済みサーバーに接続した。直接接続で子プロセスの stdio が閉じたため、前段と同じ Python の OS パイプ中継を使用。サーバーには一時会議ストアを設定し、`PATH` に `~/tools/npm/bin` を加えた。

決定的な検証用 CLI で通常席 `analyst` と人格席 `product`（`jobs`）の会議を作成し、`run_meeting` → `get_state` → `approve` → `get_state` を呼び出した。会議 `684c9b2c-f539-42e1-9178-cdc23fe08ed1` の `APPROVED` を確認してから `council.get_share_card` を明示的に呼び出した。再取得でも同一の JSON が返り、両席の回答本文の識別文字列は含まれなかった。実モデル推論の再実行は不要で、秘密値を必要とする工程は発生しなかった。

```json
{
  "topic": "議事録検索の試験導入を1チームに絞るべきか",
  "meeting_state": "APPROVED",
  "participants": [
    {
      "seat_id": "analyst",
      "model": "codex"
    },
    {
      "seat_id": "product",
      "model": "codex",
      "persona_name": "スティーブ・ジョブズ",
      "contribution_label": "視点提示"
    }
  ],
  "conclusion": "議事録検索を1チームで試験導入する。\n検索完了までの時間を計測する。",
  "minority_opinion": "検索頻度の高いチームも候補に加える。",
  "round_count": 3
}
```

## 変更パス

- `src/core/index.ts`
- `src/core/meeting.ts`
- `src/core/model.ts`
- `src/core/share-card.ts`
- `src/core/types.ts`
- `src/core/validation.ts`
- `src/http/host-runner.ts`
- `src/mcp/server.ts`
- `src/mcp/tools.ts`
- `test/core.test.ts`
- `test/mcp.test.ts`
- `share-card-result.md`

## 回帰確認

- `npm run build` と `git diff --check` は終了コード 0。
- `npm test -- --pool=threads --maxWorkers=1 test/store-presence.test.ts test/store-link-port.test.ts` は329件通過。
- `npm test -- --maxWorkers=1 --exclude 'app/**' --exclude 'test/store-link-port.test.ts' --exclude 'test/store-presence.test.ts'` は268件通過、既存の1件はスキップ。合議カードの追加6件と MCP 統合テストを含む。
- `node app/scripts/navigation-gate.test.mjs` は3件通過。既存のモジュール種別警告が出る。
- 合計600件通過、1件スキップ。

## 作業状態

変更は `feat/share-card` の作業コピーに保存済み。`.git` が読み取り専用のためコミット未実施。push、PR、マージは未実施。
