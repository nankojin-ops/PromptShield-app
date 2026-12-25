---
name: quality-harness
description: Operates the deterministic orchestration harness CLI (node .agents/harness/harness.mjs) and interprets Antigravity lifecycle hooks across Gates A-F.
---

# Quality Harness Operations

親エージェントは品質ゲートを自己申告ではなく、`node .agents/harness/harness.mjs` と `.agents/hooks.json` による機械的ガードで強制する。

## 標準ライフサイクルとコマンド

1. **開始・初期化（Preflight）**
   ```bash
   node .agents/harness/harness.mjs init --task-id <task-id> --title "<タイトル>"
   ```
   - `artifacts/agent-quality/<task-id>/` へテンプレートを複製し、`harness-state.json` と `active-task.json` を作成する。
   - タスク開始前の未コミット変更（`existingDirtyFiles`）を自動スナップショットし、保護対象として隔離する。
   - `.gitignore`（または既存dirty時は `.git/info/exclude`）へ `review.diff`、`**/review.diff`、`artifacts/agent-quality/` を自動登録する。

2. **ゲート検証（Preflight / Gate A〜E）**
   ```bash
   node .agents/harness/harness.mjs gate-check --gate preflight
   node .agents/harness/harness.mjs gate-check --gate A
   node .agents/harness/harness.mjs gate-check --gate B
   node .agents/harness/harness.mjs gate-check --gate C
   node .agents/harness/harness.mjs gate-check --gate D
   node .agents/harness/harness.mjs gate-check --gate E
   ```
   - 非ゼロ終了コードの場合、出力された不足事項を解消するまで次工程へ進まない。

3. **実装凍結とスナップショット生成（Gate C 終端）**
   ```bash
   node .agents/harness/harness.mjs freeze
   ```
   - 今回のタスク変更のみから `review.diff` を生成し、`frozen = true`, `frozenHead`, `frozenTreeHash` を記録する。
   - `frozen = true` の間、`PreToolUse` Hook が `artifacts/agent-quality/<task-id>/` 以外のコード編集・ファイル書き換えを機械的にブロックする。

4. **監査・一致検証（Gate D）**
   ```bash
   node .agents/harness/harness.mjs verify-freeze
   node .agents/harness/harness.mjs verify-run --check unit-tests --cmd "<テストコマンド>"
   ```
   - `verify-run` は非破壊コマンドを実行し、`logs/<check>-round<N>.log` へ秘密情報をマスクした上で記録する。

5. **修正サイクルの凍結解除（最大3回上限）**
   ```bash
   node .agents/harness/harness.mjs unfreeze --reason remediation
   ```
   - `cycleCount` を加算し `round` を進める。上限（既定3回）を超える4回目は自動拒否され、`ESCALATED` 状態へ遷移する。
   - 修正サイクル上限で `ESCALATED` になった後、人間が追加修正を許可して再開する場合は `resume --force --extra-cycles <n>` を使用する（`cycleCount` の監査記録は維持したまま `maxRemediationCycles` を加算）。

6. **クリーンアップと納品（Gate F）**
   ```bash
   node .agents/harness/harness.mjs cleanup-diff
   node .agents/harness/harness.mjs release --commit-message "<日本語コミットメッセージ>"
   ```
   - 詳細は `release-delivery` スキルを参照。

7. **状態確認・一時停止・再開・エスカレーション**
   ```bash
   node .agents/harness/harness.mjs status --json
   node .agents/harness/harness.mjs block --reason "<理由>"
   node .agents/harness/harness.mjs resume [--force] [--extra-cycles <n>]
   node .agents/harness/harness.mjs escalate --reason "<理由>"
   ```
   - ユーザー判断待ちや認証不足で一時停止したい場合は `block`、3サイクル超過等で人間引き継ぎする場合は `escalate` を実行する。これらを実行すると `Stop` Hook の強制継続が安全に解除される。
   - 停止原因ごとの再開方法：
     - `block` による一時停止：`resume` で続きのゲートから再開可能。
     - `stop-gate` / `gate-check` 上限超過による `ESCALATED`：`resume --force` で連続失敗カウンタが `0` にリセットされて再開可能。
     - 修正サイクル上限超過による `ESCALATED`：コード修正なしで進むなら `resume --force`、追加修正を許可するなら `resume --force --extra-cycles <n>`（`--force` 併用必須・1以上の整数、`cycleCount` を保持したまま `maxRemediationCycles` を加算）で再開する。人間の明示指示なしに `--force` や `--extra-cycles` を実行してはならない。

## Antigravity Lifecycle Hooks の動作

- `SessionStart`: 進行中タスクがある場合、現在のゲートと状態をコンテキストに注入する。
- `PreToolUse`: 凍結中のコード改変、`review.diff` の誤編集・ステージング、破壊的Git操作（`reset --hard`, `push --force`, `clean -f` 等）、タスク中の直接 `git commit`/`git push`/`git add -A` をブロックする。既存ユーザー変更への書き込みには確認（`force_ask`）を要求する。
- `PostToolUse`: ツール実行履歴を秘密情報マスク付きで `logs/harness-audit.jsonl` に記録する。
- `Stop`: タスクが `IN_PROGRESS` のまま完了・`block`・`escalate` せずに終了しようとすると `decision: "continue"` で引き戻す。
