---
name: remediation-triage
description: Consolidates independent review and QA findings, assigns severity and owners, identifies root causes, and controls remediation and re-review loops.
---

# Remediation Triage and Fix Loop

## 統合
- 同じ根本原因の指摘は重複統合し、元の報告IDを保持する。
- 根拠のない意見と、再現可能な欠陥を区別する。
- P0-P3を付け、影響・発生条件・修正範囲を明確にする。

## 修正
- P0 / P1は必ず修正。
- P2は修正するか、影響・回避策・承認者を `## Accepted risks` に記録して `ACCEPTED` とする。P2のみ残存で収束しにくい場合はリスク受容による通過を優先検討する。
- P3は対応 / 非対応と理由を記録するのみで、P3のみを理由に修正サイクル（`unfreeze --reason remediation`）を開始しない。
- 根本原因を直し、再発防止テストを追加する。

## 再検証
- 修正Issueに対応するテストと回帰テストを再実行する。
- 変更差分を更新し、Round 2 以降の再レビューでは「前回 P0 / P1 指摘の解消確認」と「修正差分による新たな P0 / P1 回帰の有無」にスコープを限定する（既出範囲からの新規 P2 / P3 掘り起こしを禁止）。
- `findings.md` は過去ラウンドの `OPEN` 行を別テーブルに残さず、同一テーブル内の `Status` 列を規定トークン（`FIXED` / `RESOLVED` / `CLOSED` / `ACCEPTED` 等、補足括弧なし）でインプレース更新する。
- 同じ根本原因・同一エラーが2回連続で解消しない場合、または環境制約（`INCOMPLETE`）でコード修正不能な場合は、残サイクルを消費し切らずに `block` または `escalate` する。
- 修正前に `node .agents/harness/harness.mjs unfreeze --reason remediation` を実行し、修正後に再度 `freeze` して新しい `Frozen tree hash` と `Review round` で再レビューする。
- 修正サイクル上限（既定3回）を超過した場合、`unfreeze` は自動拒否され `ESCALATED` 状態となるため、人間へエスカレーションする。`ESCALATED` 後は人間の明示指示なしに `resume` や再 `init` でループを再開しない。人間の判断で追加修正を許可して再開する場合は、`node .agents/harness/harness.mjs resume --force --extra-cycles <n>` を使用する（`cycleCount` は保持したまま `maxRemediationCycles` を加算する）。
