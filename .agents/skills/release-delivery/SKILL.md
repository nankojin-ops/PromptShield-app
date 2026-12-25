---
name: release-delivery
description: Executes Gate F release delivery: deletes review.diff, ensures .gitignore protection, creates/uses delivery branch, commits only task code/tests, scans for secrets, and pushes to GitHub.
---

# Release Delivery (Gate F)

Gate E 合格後に、`review.diff` を確実に削除した上で本番コード・テストのみをコミットし、GitHub へ安全に自動プッシュするための手順。

## 不変ルール

1. **Gate E 合格が前提**：`gate-check --gate E` が不合格のままコミット・プッシュを行わない。
2. **`review.diff` の完全削除と除外保護**：
   - コミット前に `artifacts/agent-quality/<task-id>/review.diff`（および残存するすべての `review.diff`）を物理削除する。
   - `.gitignore`（開始前から `.gitignore` にユーザー変更がある場合は `.git/info/exclude`）に `review.diff`、`**/review.diff`、`artifacts/agent-quality/` を登録する。
3. **コミット対象は本番コード・テストのみ**：
   - `artifacts/agent-quality/` 配下の作業記録・ログや `review.diff` は一切ステージ・コミットしない。
   - タスク開始前からのユーザー既存未コミット変更（`existingDirtyFiles`）もステージしない。
4. **ハイブリッドブランチ運用**：
   - 現在ブランチが保護ブランチ（`main` / `master`）または detached HEAD の場合のみ、作業ブランチ `agent/<task-id>` を自動作成してコミット＆プッシュする。
   - すでに作業ブランチ（例：`feat/...`, `fix/...`）にいる場合は、そのブランチのままコミット＆プッシュする。
   - `--force` / `-f` / `--force-with-lease` は全面禁止。

## 実行手順

1. **ドライラン確認（推奨）**
   ```bash
   node .agents/harness/harness.mjs release --dry-run --commit-message "feat(<scope>): <変更要約>"
   ```
   予定ブランチ・対象ファイル一覧・リモートURL・`review.diff` 削除対象を確認する。

2. **コミット＆GitHub自動プッシュ実行**
   ```bash
   node .agents/harness/harness.mjs release --commit-message "feat(<scope>): <変更要約>"
   ```
   ハーネスは内部で以下を決定論的に実行する：
   - 凍結スナップショット一致検証 (`verifyFreeze`)
   - `review.diff` の物理削除およびGit indexからの除外 (`cleanupReviewDiff`)
   - `.gitignore` / `.git/info/exclude` 保護再確認
   - ハイブリッド規則に基づくブランチ準備
   - タスク変更ファイルのみの限定ステージング (`git add -A -- <targetFiles>`)
   - ステージング済みファイルの禁止パス再検査・シークレットパターン検出
   - コミット実行およびローカルコミットSHA記録
   - `git push -u <remote> <branch>` と `git ls-remote` による反映一致検証
   - `acceptance.md` への Gate F 証跡記録および状態 `COMPLETED` 遷移

3. **リモート未設定・認証エラー・競合時のリカバリ**
   - ローカルコミット成功後に `git push` が失敗した場合、ハーネスはローカルコミットを保持したまま `BLOCKED` 状態にする。
   - リモート登録や認証設定・リモート追従を解消した後、再コミットせず以下でプッシュのみ再実行する：
     ```bash
     node .agents/harness/harness.mjs resume
     node .agents/harness/harness.mjs release --push-only
     ```
   - 人間の操作（GitHub認証やリポジトリ作成など）が必要な場合はユーザーへ理由・対象ブランチ・ローカルコミットSHAを報告して停止する。
