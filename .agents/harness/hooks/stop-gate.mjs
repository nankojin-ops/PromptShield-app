import {
  appendAuditLog,
  loadConfig,
  readActiveTask,
  readStdinJson,
  resolveRepoRoot,
  writeState,
} from '../lib/common.mjs';
import { validateGate } from '../lib/gates.mjs';
import { findReviewDiffFiles } from '../lib/policy.mjs';

function main() {
  const payload = readStdinJson();

  if (payload?.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') {
    process.stdout.write(`${JSON.stringify({ decision: 'allow' })}\n`);
    return;
  }

  if (payload?.fullyIdle === false) {
    process.stdout.write(`${JSON.stringify({ decision: 'allow' })}\n`);
    return;
  }

  if (payload?.continuationActive === true) {
    process.stdout.write(`${JSON.stringify({ decision: 'allow' })}\n`);
    return;
  }

  const hint = payload?.workspacePaths?.[0] || payload?.cwd || process.cwd();
  const repoRoot = resolveRepoRoot(hint);
  const config = loadConfig(repoRoot);
  const activeState = readActiveTask(repoRoot, config);

  if (!activeState || activeState.status !== 'IN_PROGRESS') {
    process.stdout.write(`${JSON.stringify({ decision: 'allow' })}\n`);
    return;
  }

  const gateE = validateGate(repoRoot, config, activeState, 'E');
  const remainingDiffs = findReviewDiffFiles(repoRoot, config);

  let reason = '';
  let errorKey = '';
  if (!gateE.ok) {
    const firstErr = gateE.errors[0] || `Gate ${activeState.currentGate} 未完了`;
    errorKey = `gate:${activeState.currentGate}:${firstErr}`;
    reason = `品質ゲートタスク "${activeState.taskId}" がまだ完了していません (Current Gate: ${activeState.currentGate}, Frozen: ${activeState.frozen}, 理由: ${firstErr})。手順を最後まで進めるか、停止が必要な場合は "node .agents/harness/harness.mjs block --reason ..." または "escalate --reason ..." を実行してください。`;
  } else if (remainingDiffs.length > 0) {
    errorKey = `remaining-diff:${remainingDiffs.join(',')}`;
    reason = `Gate E は合格していますが review.diff (${remainingDiffs.join(', ')}) が残存しています。"node .agents/harness/harness.mjs release --task-id ${activeState.taskId}" を実行して review.diff 削除・コミット・GitHubプッシュを完了してください。`;
  } else if (activeState.gates?.F !== 'passed') {
    errorKey = 'gate-f-pending';
    reason = `Gate E まで合格済みですが Gate F（自動コミット＆GitHubプッシュ）が未完了です。"node .agents/harness/harness.mjs release --task-id ${activeState.taskId}" を実行してください。停止が必要な場合は "block" を実行してください。`;
  } else {
    process.stdout.write(`${JSON.stringify({ decision: 'allow' })}\n`);
    return;
  }

  const maxContinuations = config.maxStopContinuations || 5;
  const maxRepeated = config.maxRepeatedStopReason || 2;
  const nextCount = (activeState.stopGateContinuations || 0) + 1;
  const nextRepeated =
    activeState.lastStopGateKey === errorKey ? (activeState.repeatedStopGateCount || 0) + 1 : 1;

  if (nextCount > maxContinuations || nextRepeated > maxRepeated) {
    const escReason =
      nextRepeated > maxRepeated
        ? `Stop Gate で同一の未完了理由が ${nextRepeated} 回連続したため停滞と判断し、自動継続を停止して人間へエスカレーションしました (${errorKey})。`
        : `Stop Gate の強制継続回数上限 (${maxContinuations} 回) を超過したため自動継続を停止し、人間へエスカレーションしました。`;
    writeState(repoRoot, config, {
      ...activeState,
      status: 'ESCALATED',
      escalatedAt: new Date().toISOString(),
      escalatedReason: escReason,
      stopGateContinuations: nextCount,
      lastStopGateKey: errorKey,
      repeatedStopGateCount: nextRepeated,
    });
    appendAuditLog(repoRoot, config, activeState.taskId, {
      event: 'stop-gate-circuit-break',
      currentGate: activeState.currentGate,
      stopGateContinuations: nextCount,
      repeatedStopGateCount: nextRepeated,
      reason: escReason,
    });
    process.stdout.write(`${JSON.stringify({ decision: 'allow' })}\n`);
    return;
  }

  writeState(repoRoot, config, {
    ...activeState,
    stopGateContinuations: nextCount,
    lastStopGateKey: errorKey,
    repeatedStopGateCount: nextRepeated,
  });

  const reasonWithCounter = `${reason} (Stop継続 ${nextCount}/${maxContinuations}, 同一理由 ${nextRepeated}/${maxRepeated})`;

  appendAuditLog(repoRoot, config, activeState.taskId, {
    event: 'stop-gate-continue',
    currentGate: activeState.currentGate,
    stopGateContinuations: nextCount,
    repeatedStopGateCount: nextRepeated,
    reason: reasonWithCounter,
  });

  process.stdout.write(
    `${JSON.stringify({
      decision: 'continue',
      reason: reasonWithCounter,
    })}\n`
  );
}

try {
  main();
} catch {
  process.stdout.write(`${JSON.stringify({ decision: 'allow' })}\n`);
}
