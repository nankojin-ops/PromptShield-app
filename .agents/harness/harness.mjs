#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  appendAuditLog,
  ensureDir,
  getTaskDir,
  isGitRepo,
  loadConfig,
  readActiveTaskId,
  readState,
  resolveRepoRoot,
  resolveTemplatesDir,
  sanitizeTaskId,
  sha256Text,
  toPosixPath,
  writeActivePointer,
  writeState,
} from './lib/common.mjs';
import {
  cleanupReviewDiff,
  ensureGitignoreProtection,
  executeRelease,
  freezeSnapshot,
  getCurrentBranchInfo,
  getHeadSha,
  prepareDeliveryBranch,
  snapshotDirtyFiles,
  verifyFreeze,
} from './lib/git-ops.mjs';
import { validateGate } from './lib/gates.mjs';
import { findReviewDiffFiles, redactSecrets, validateVerifyCommand } from './lib/policy.mjs';

const BOOLEAN_FLAGS = new Set(['json', 'dry-run', 'push-only', 'help', 'force']);
const VALUE_FLAGS = new Set([
  'task-id',
  'title',
  'branch',
  'remote',
  'gate',
  'reason',
  'check',
  'cmd',
  'commit-message',
  'extra-cycles',
  'repo',
]);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        const key = token.slice(2, eqIdx);
        const val = token.slice(eqIdx + 1);
        flags[key] = val;
      } else {
        const key = token.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else if (VALUE_FLAGS.has(key)) {
          if (i + 1 >= argv.length) {
            throw new Error(`オプション --${key} には値の指定が必要です。`);
          }
          flags[key] = argv[i + 1];
          i += 1;
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith('--')) {
            flags[key] = next;
            i += 1;
          } else {
            flags[key] = true;
          }
        }
      }
    } else if (token === '-h') {
      flags.help = true;
    } else {
      positionals.push(token);
    }
  }

  return {
    subcommand: positionals[0] || '',
    positionals: positionals.slice(1),
    flags,
  };
}

function printResult(payload, asJson, isError = false) {
  if (asJson) {
    const stream = isError ? process.stderr : process.stdout;
    stream.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  const stream = isError ? process.stderr : process.stdout;
  if (typeof payload === 'string') {
    stream.write(`${payload}\n`);
    return;
  }
  if (payload && payload.message) {
    stream.write(`${payload.message}\n`);
  } else {
    stream.write(`${JSON.stringify(payload, null, 2)}\n`);
  }
}

function printHelp() {
  const helpText = `Antigravity Quality-Gated Orchestration Harness CLI v2.0.0

Usage:
  node .agents/harness/harness.mjs <command> [options]

Commands:
  init            --task-id <id> [--title <title>] [--branch <branch>] [--remote <remote>] [--force]
  status          [--task-id <id>] [--json]
  prepare-branch  [--task-id <id>] [--branch <branch>] [--json]
  gate-check      --gate <preflight|A|B|C|D|E|F> [--task-id <id>] [--json]
  freeze          [--task-id <id>] [--json]
  verify-freeze   [--task-id <id>] [--json]
  unfreeze        --reason <remediation|release> [--task-id <id>] [--json]
  verify-run      --check <name> --cmd "<command>" [--task-id <id>] [--json]
  cleanup-diff    [--task-id <id>] [--json]
  release         [--task-id <id>] [--commit-message <msg>] [--remote <remote>] [--branch <branch>] [--dry-run] [--push-only] [--json]
  block           --reason "<reason>" [--task-id <id>] [--json]
  resume          [--task-id <id>] [--force] [--extra-cycles <n>] [--json]
  escalate        --reason "<reason>" [--task-id <id>] [--json]

Global Options:
  --repo <path>   リポジトリルートを明示指定
  --json          JSON形式で結果を出力
  --help, -h      このヘルプを表示
`;
  process.stdout.write(helpText);
}

function replaceOrFillMetaLine(content, label, value) {
  if (!value) {
    return content;
  }
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^(\\s*[-*]\\s+${escaped}\\s*:).*$`, 'im');
  if (re.test(content)) {
    return content.replace(re, `$1 ${value}`);
  }
  return content;
}

function requireTaskState(repoRoot, config, taskIdOpt) {
  const resolvedId = taskIdOpt ? sanitizeTaskId(taskIdOpt) : readActiveTaskId(repoRoot, config);
  if (!resolvedId) {
    throw new Error('アクティブなタスクが見つかりません。先に "harness.mjs init --task-id <id>" を実行してください。');
  }
  const state = readState(repoRoot, config, resolvedId);
  if (!state) {
    throw new Error(`タスク "${resolvedId}" の状態ファイル (harness-state.json) が見つかりません。`);
  }
  return state;
}

function cmdInit(repoRoot, config, flags, asJson) {
  if (!isGitRepo(repoRoot)) {
    throw new Error(`Gitリポジトリではありません (${repoRoot})。先に git init を実行してください。`);
  }
  const rawTaskId = flags['task-id'];
  if (!rawTaskId || rawTaskId === true) {
    throw new Error('init には --task-id <id> の指定が必須です。');
  }
  const taskId = sanitizeTaskId(rawTaskId);
  const activeId = readActiveTaskId(repoRoot, config);
  if (activeId && activeId !== taskId) {
    const activeState = readState(repoRoot, config, activeId);
    if (activeState && activeState.status === 'IN_PROGRESS') {
      throw new Error(
        `別タスク "${activeId}" がまだ IN_PROGRESS です。先に完了 (release)、block、または escalate してから新タスクを開始してください。`
      );
    }
  }

  const existingState = readState(repoRoot, config, taskId);
  if (existingState && existingState.status === 'IN_PROGRESS' && !flags.force) {
    throw new Error(
      `タスク "${taskId}" は既に IN_PROGRESS です。現在の状態を確認するには "harness.mjs status --task-id ${taskId}" を実行してください。`
    );
  }
  if (existingState && existingState.status === 'ESCALATED' && !flags.force) {
    throw new Error(
      `タスク "${taskId}" は ESCALATED（人間エスカレーション済み）のため自動再初期化できません。人間の確認後に再初期化する場合は --force を明示指定してください。`
    );
  }

  const templatesDir = resolveTemplatesDir(repoRoot, config);
  if (!templatesDir) {
    throw new Error('TEMPLATES ディレクトリが見つかりません。');
  }

  const taskDir = getTaskDir(repoRoot, config, taskId);
  const logsDir = path.join(taskDir, 'logs');
  ensureDir(taskDir);
  ensureDir(logsDir);

  const copiedFiles = [];
  for (const fileName of fs.readdirSync(templatesDir)) {
    if (!fileName.endsWith('.md')) {
      continue;
    }
    const src = path.join(templatesDir, fileName);
    const dst = path.join(taskDir, fileName);
    if (!fs.existsSync(dst)) {
      fs.copyFileSync(src, dst);
      copiedFiles.push(fileName);
    }
  }

  const branchInfo = getCurrentBranchInfo(repoRoot);
  const baseBranch = branchInfo.branch || 'DETACHED';
  const targetRemote =
    typeof flags.remote === 'string' && flags.remote.trim()
      ? flags.remote.trim()
      : config.defaultRemote || 'origin';
  const protectedList = config.protectedBranches || ['main', 'master'];
  const autoBranch =
    branchInfo.detached || protectedList.includes(baseBranch)
      ? `${config.branchPrefix || 'agent/'}${taskId}`
      : baseBranch;
  const targetBranch =
    typeof flags.branch === 'string' && flags.branch.trim() ? flags.branch.trim() : autoBranch;
  const title = typeof flags.title === 'string' ? flags.title.trim() : '';

  const briefPath = path.join(taskDir, 'task-brief.md');
  if (fs.existsSync(briefPath)) {
    let brief = fs.readFileSync(briefPath, 'utf8');
    brief = replaceOrFillMetaLine(brief, 'Task ID', taskId);
    if (title) {
      brief = replaceOrFillMetaLine(brief, 'Title', title);
    }
    brief = replaceOrFillMetaLine(brief, 'Date', new Date().toISOString().slice(0, 10));
    brief = replaceOrFillMetaLine(brief, 'Target revision / initial working tree', getHeadSha(repoRoot));
    brief = replaceOrFillMetaLine(brief, 'Base branch', baseBranch);
    brief = replaceOrFillMetaLine(brief, 'Target delivery branch', targetBranch);
    brief = replaceOrFillMetaLine(brief, 'Remote', targetRemote);
    fs.writeFileSync(briefPath, brief, 'utf8');
  }

  for (const docName of ['design.md', 'task-plan.md', 'test-matrix.md', 'findings.md', 'verification.md', 'acceptance.md']) {
    const p = path.join(taskDir, docName);
    if (fs.existsSync(p)) {
      let content = fs.readFileSync(p, 'utf8');
      content = replaceOrFillMetaLine(content, 'Task ID', taskId);
      fs.writeFileSync(p, content, 'utf8');
    }
  }

  const existingDirtyFiles = snapshotDirtyFiles(repoRoot, config);
  const giRes = ensureGitignoreProtection(repoRoot, config, existingDirtyFiles);

  const initialState = {
    version: config.version || '2.0.0',
    taskId,
    title: title || '',
    status: 'IN_PROGRESS',
    currentGate: 'preflight',
    round: 1,
    cycleCount: 0,
    maxRemediationCycles: config.maxRemediationCycles || 3,
    stopGateContinuations: 0,
    lastStopGateKey: null,
    repeatedStopGateCount: 0,
    gateFailureStreak: { gate: null, count: 0, lastError: null },
    frozen: false,
    frozenAt: null,
    frozenHead: null,
    frozenTreeHash: null,
    frozenDiffSha256: null,
    frozenFiles: [],
    baseBranch,
    targetBranch: typeof flags.branch === 'string' && flags.branch.trim() ? flags.branch.trim() : '',
    plannedDeliveryBranch: targetBranch,
    targetRemote,
    existingDirtyFiles,
    preservedDirtyFiles: Object.keys(existingDirtyFiles),
    mutatedExistingDirtyFiles: [],
    gitignoreTarget: giRes.target,
    gitignoreModifiedByHarness: giRes.modified,
    gates: {
      preflight: 'pending',
      A: 'pending',
      B: 'pending',
      C: 'pending',
      D: 'pending',
      E: 'pending',
      F: 'pending',
    },
    verificationRuns: [],
    release: null,
    createdAt: new Date().toISOString(),
  };

  const saved = writeState(repoRoot, config, initialState);
  writeActivePointer(repoRoot, config, taskId);
  appendAuditLog(repoRoot, config, taskId, {
    event: 'init',
    baseBranch,
    targetRemote,
    gitignoreTarget: giRes.target,
    existingDirtyCount: Object.keys(existingDirtyFiles).length,
  });

  const result = {
    ok: true,
    taskId,
    taskDir: toPosixPath(path.relative(repoRoot, taskDir)),
    copiedTemplates: copiedFiles,
    baseBranch,
    plannedDeliveryBranch: targetBranch,
    targetRemote,
    gitignoreTarget: giRes.target,
    gitignoreModified: giRes.modified,
    existingDirtyFilesCount: Object.keys(existingDirtyFiles).length,
    state: saved,
    message: `タスク "${taskId}" を初期化しました (${toPosixPath(path.relative(repoRoot, taskDir))})。既存未コミットファイル保護数: ${Object.keys(existingDirtyFiles).length}`,
  };
  printResult(result, asJson);
}

function cmdStatus(repoRoot, config, flags, asJson) {
  const taskId = flags['task-id'] ? sanitizeTaskId(flags['task-id']) : readActiveTaskId(repoRoot, config);
  if (!taskId) {
    const out = {
      ok: true,
      activeTaskId: null,
      status: 'IDLE',
      message: '現在アクティブな品質ハーネスタスクはありません。',
    };
    printResult(out, asJson);
    return;
  }

  const state = readState(repoRoot, config, taskId);
  if (!state) {
    throw new Error(`タスク "${taskId}" の状態ファイルが見つかりません。`);
  }
  const branchInfo = isGitRepo(repoRoot) ? getCurrentBranchInfo(repoRoot) : { branch: null, detached: true };
  const remainingDiffs = findReviewDiffFiles(repoRoot, config);
  const freezeStatus = state.frozen ? verifyFreeze(repoRoot, config, state) : null;

  const out = {
    ok: true,
    taskId: state.taskId,
    status: state.status,
    currentGate: state.currentGate,
    round: state.round,
    cycleCount: state.cycleCount,
    maxRemediationCycles: state.maxRemediationCycles || config.maxRemediationCycles || 3,
    frozen: state.frozen,
    freezeConsistent: freezeStatus ? freezeStatus.ok : null,
    currentBranch: branchInfo.branch || 'DETACHED',
    gates: state.gates,
    remainingReviewDiffs: remainingDiffs,
    release: state.release,
    message: `Task: ${state.taskId} | Status: ${state.status} | Gate: ${state.currentGate} | Frozen: ${state.frozen} | Round: ${state.round} (Cycles: ${state.cycleCount}/${state.maxRemediationCycles || 3})`,
  };
  printResult(out, asJson);
}

function cmdPrepareBranch(repoRoot, config, flags, asJson) {
  const state = requireTaskState(repoRoot, config, flags['task-id']);
  const requested = typeof flags.branch === 'string' ? flags.branch : state.targetBranch;
  const prep = prepareDeliveryBranch(repoRoot, config, state, requested);
  writeState(repoRoot, config, {
    ...state,
    targetBranch: prep.branch,
  });
  appendAuditLog(repoRoot, config, state.taskId, {
    event: 'prepare-branch',
    ...prep,
  });
  printResult(
    {
      ok: true,
      ...prep,
      message: `納品ブランチを準備しました: ${prep.branch} (strategy: ${prep.strategy})`,
    },
    asJson
  );
}

const GATE_ORDER = ['preflight', 'A', 'B', 'C', 'D', 'E', 'F'];

function nextGateAfter(gate) {
  const idx = GATE_ORDER.indexOf(gate);
  if (idx < 0 || idx + 1 >= GATE_ORDER.length) {
    return gate;
  }
  return GATE_ORDER[idx + 1];
}

function cmdGateCheck(repoRoot, config, flags, asJson) {
  const gateArg = flags.gate;
  if (!gateArg || gateArg === true) {
    throw new Error('gate-check には --gate <preflight|A|B|C|D|E|F> の指定が必須です。');
  }
  const state = requireTaskState(repoRoot, config, flags['task-id']);
  const check = validateGate(repoRoot, config, state, gateArg);

  appendAuditLog(repoRoot, config, state.taskId, {
    event: 'gate-check',
    gate: check.gate,
    ok: check.ok,
    errors: check.errors,
  });

  if (!check.ok) {
    const firstErr = check.errors[0] || '';
    const prevStreak = state.gateFailureStreak || { gate: null, count: 0, lastError: null };
    const nextStreakCount = prevStreak.gate === check.gate ? (prevStreak.count || 0) + 1 : 1;
    const maxConsecutive = config.maxConsecutiveGateFailures || 5;
    const nextStreak = { gate: check.gate, count: nextStreakCount, lastError: firstErr };

    if (nextStreakCount >= maxConsecutive) {
      const escReason = `Gate ${check.gate} の検証が ${nextStreakCount} 回連続で不合格となったため自動停止し、人間へエスカレーションします (直近エラー: ${firstErr})。`;
      const escalated = writeState(repoRoot, config, {
        ...state,
        status: 'ESCALATED',
        escalatedAt: new Date().toISOString(),
        escalatedReason: escReason,
        gateFailureStreak: nextStreak,
      });
      appendAuditLog(repoRoot, config, state.taskId, {
        event: 'gate-check-escalate-auto',
        gate: check.gate,
        consecutiveFailures: nextStreakCount,
        reason: escReason,
      });
      printResult(
        {
          ok: false,
          escalated: true,
          gate: check.gate,
          taskId: state.taskId,
          errors: check.errors,
          state: escalated,
          message: `${escReason}\n- ${check.errors.join('\n- ')}`,
        },
        asJson,
        true
      );
      process.exitCode = 2;
      return;
    }

    writeState(repoRoot, config, {
      ...state,
      gateFailureStreak: nextStreak,
    });
    const out = {
      ok: false,
      gate: check.gate,
      taskId: state.taskId,
      errors: check.errors,
      consecutiveFailures: nextStreakCount,
      maxConsecutiveGateFailures: maxConsecutive,
      message: `Gate ${check.gate} 不合格 (連続失敗 ${nextStreakCount}/${maxConsecutive}):\n- ${check.errors.join('\n- ')}`,
    };
    printResult(out, asJson, true);
    process.exitCode = 1;
    return;
  }

  const gateIdx = GATE_ORDER.indexOf(check.gate);
  const updatedGates = { ...(state.gates || {}) };
  for (let i = 0; i <= gateIdx; i++) {
    updatedGates[GATE_ORDER[i]] = 'passed';
  }
  const nextCurrent = check.gate === 'F' ? 'F' : nextGateAfter(check.gate);
  writeState(repoRoot, config, {
    ...state,
    currentGate: nextCurrent,
    gates: updatedGates,
    stopGateContinuations: 0,
    lastStopGateKey: null,
    repeatedStopGateCount: 0,
    gateFailureStreak: { gate: null, count: 0, lastError: null },
  });

  printResult(
    {
      ok: true,
      gate: check.gate,
      nextGate: nextCurrent,
      taskId: state.taskId,
      acIds: check.acIds,
      message: `Gate ${check.gate} 合格 (次のゲート: ${nextCurrent})`,
    },
    asJson
  );
}

function cmdFreeze(repoRoot, config, flags, asJson) {
  const state = requireTaskState(repoRoot, config, flags['task-id']);
  if (state.status !== 'IN_PROGRESS') {
    throw new Error(`タスク状態が "${state.status}" のため freeze できません。`);
  }
  const res = freezeSnapshot(repoRoot, config, state);
  if (res.state && (res.state.stopGateContinuations > 0 || res.state.gateFailureStreak?.count > 0)) {
    writeState(repoRoot, config, {
      ...res.state,
      stopGateContinuations: 0,
      lastStopGateKey: null,
      repeatedStopGateCount: 0,
      gateFailureStreak: { gate: null, count: 0, lastError: null },
    });
  }
  appendAuditLog(repoRoot, config, state.taskId, {
    event: 'freeze',
    round: res.state.round,
    headSha: res.headSha,
    treeHash: res.treeHash,
    fileCount: res.fileCount,
  });

  printResult(
    {
      ok: true,
      taskId: state.taskId,
      round: res.state.round,
      reviewDiffPath: res.reviewDiffPath,
      headSha: res.headSha,
      treeHash: res.treeHash,
      diffSha256: res.diffSha256,
      fileCount: res.fileCount,
      files: res.files,
      preservedDirtyFiles: res.preservedDirtyFiles,
      mutatedExistingDirtyFiles: res.mutatedExistingDirtyFiles,
      message: `差分を凍結しました (${res.reviewDiffPath})。HEAD=${res.headSha} | TreeHash=${res.treeHash} | Files=${res.fileCount}`,
    },
    asJson
  );
}

function cmdVerifyFreeze(repoRoot, config, flags, asJson) {
  const state = requireTaskState(repoRoot, config, flags['task-id']);
  const res = verifyFreeze(repoRoot, config, state);
  appendAuditLog(repoRoot, config, state.taskId, {
    event: 'verify-freeze',
    ok: res.ok,
    reason: res.reason || null,
  });
  if (!res.ok) {
    printResult(
      {
        ok: false,
        taskId: state.taskId,
        ...res,
        message: `凍結スナップショット検証失敗: ${res.reason}`,
      },
      asJson,
      true
    );
    process.exitCode = 1;
    return;
  }
  printResult(
    {
      ok: true,
      taskId: state.taskId,
      ...res,
      message: `凍結スナップショット一致確認 OK (HEAD=${res.headSha}, TreeHash=${res.treeHash}, Files=${res.fileCount})`,
    },
    asJson
  );
}

function cmdUnfreeze(repoRoot, config, flags, asJson) {
  const state = requireTaskState(repoRoot, config, flags['task-id']);
  if (state.status !== 'IN_PROGRESS') {
    throw new Error(`タスク状態が "${state.status}" のため unfreeze できません。`);
  }
  if (!state.frozen) {
    throw new Error('現在凍結状態 (frozen === true) ではないため unfreeze は不要です。');
  }
  const reason = String(flags.reason || '').trim().toLowerCase();
  if (!['remediation', 'release'].includes(reason)) {
    throw new Error('unfreeze には --reason remediation または --reason release の指定が必須です。');
  }

  if (reason === 'remediation') {
    const maxCycles = state.maxRemediationCycles || config.maxRemediationCycles || 3;
    const nextCycle = (state.cycleCount || 0) + 1;
    if (nextCycle > maxCycles) {
      const escReason = `修正サイクル上限 (${maxCycles} 回) を超過したため自動再修正を停止し、人間へエスカレーションします。`;
      const escalated = writeState(repoRoot, config, {
        ...state,
        status: 'ESCALATED',
        escalatedAt: new Date().toISOString(),
        escalatedReason: escReason,
      });
      appendAuditLog(repoRoot, config, state.taskId, {
        event: 'escalate-auto',
        reason: escReason,
        cycleCount: state.cycleCount,
      });
      printResult(
        {
          ok: false,
          escalated: true,
          taskId: state.taskId,
          cycleCount: state.cycleCount,
          maxRemediationCycles: maxCycles,
          state: escalated,
          message: escReason,
        },
        asJson,
        true
      );
      process.exitCode = 2;
      return;
    }

    const nextRound = (state.round || 1) + 1;
    const updated = writeState(repoRoot, config, {
      ...state,
      frozen: false,
      currentGate: 'C',
      cycleCount: nextCycle,
      round: nextRound,
      stopGateContinuations: 0,
      lastStopGateKey: null,
      repeatedStopGateCount: 0,
      gateFailureStreak: { gate: null, count: 0, lastError: null },
      gates: {
        ...(state.gates || {}),
        C: 'pending',
        D: 'pending',
        E: 'pending',
      },
    });
    appendAuditLog(repoRoot, config, state.taskId, {
      event: 'unfreeze',
      reason: 'remediation',
      cycleCount: nextCycle,
      round: nextRound,
    });
    printResult(
      {
        ok: true,
        taskId: state.taskId,
        reason: 'remediation',
        cycleCount: nextCycle,
        maxRemediationCycles: maxCycles,
        round: nextRound,
        state: updated,
        message: `修正サイクル ${nextCycle}/${maxCycles} (Round ${nextRound}) のため凍結を解除しました。`,
      },
      asJson
    );
    return;
  }

  // reason === 'release'
  const gateE = validateGate(repoRoot, config, state, 'E');
  if (!gateE.ok) {
    throw new Error(`Gate E が合格していないため release 用凍結解除を実行できません:\n- ${gateE.errors.join('\n- ')}`);
  }
  const updated = writeState(repoRoot, config, {
    ...state,
    frozen: false,
    stopGateContinuations: 0,
    lastStopGateKey: null,
    repeatedStopGateCount: 0,
    gateFailureStreak: { gate: null, count: 0, lastError: null },
  });
  appendAuditLog(repoRoot, config, state.taskId, {
    event: 'unfreeze',
    reason: 'release',
  });
  printResult(
    {
      ok: true,
      taskId: state.taskId,
      reason: 'release',
      state: updated,
      message: 'Gate E 合格確認後、リリース用に凍結状態を解除しました。',
    },
    asJson
  );
}

function cmdVerifyRun(repoRoot, config, flags, asJson) {
  const state = requireTaskState(repoRoot, config, flags['task-id']);
  const checkName = typeof flags.check === 'string' ? flags.check.trim() : '';
  const cmdStr = typeof flags.cmd === 'string' ? flags.cmd.trim() : '';
  if (!checkName || !cmdStr) {
    throw new Error('verify-run には --check <name> と --cmd "<command>" の両方が必須です。');
  }
  const safety = validateVerifyCommand(cmdStr, {
    frozen: Boolean(state.status === 'IN_PROGRESS' && state.frozen === true),
  });
  if (!safety.ok) {
    throw new Error(safety.reason);
  }

  const sanitized = checkName.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  const safeCheck =
    sanitized && sanitized !== '.' && sanitized !== '..'
      ? sanitized
      : `check-${sha256Text(checkName).slice(0, 8)}`;
  const logsDir = path.join(getTaskDir(repoRoot, config, state.taskId), 'logs');
  ensureDir(logsDir);
  const roundNum = state.round || 1;
  let logFileName = `${safeCheck}-round${roundNum}.log`;
  let logAbsPath = path.join(logsDir, logFileName);
  let seq = 2;
  while (fs.existsSync(logAbsPath)) {
    logFileName = `${safeCheck}-round${roundNum}-${seq}.log`;
    logAbsPath = path.join(logsDir, logFileName);
    seq += 1;
  }
  const logRelPath = toPosixPath(path.relative(repoRoot, logAbsPath));

  const startedAt = new Date().toISOString();
  const proc = spawnSync(cmdStr, {
    cwd: repoRoot,
    shell: true,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const finishedAt = new Date().toISOString();
  const exitCode = typeof proc.status === 'number' ? proc.status : 1;
  const headSha = getHeadSha(repoRoot);
  const postFreezeCheck = state.frozen ? verifyFreeze(repoRoot, config, state) : null;

  const logBody = [
    `# Verification Run Log`,
    `Check: ${checkName}`,
    `Command: ${cmdStr}`,
    `Round: ${roundNum}`,
    `HEAD: ${headSha}`,
    `FrozenTreeHash: ${state.frozenTreeHash || 'N/A'}`,
    `FreezeConsistentAfterRun: ${postFreezeCheck ? String(postFreezeCheck.ok) : 'N/A'}`,
    `StartedAt: ${startedAt}`,
    `FinishedAt: ${finishedAt}`,
    `ExitCode: ${exitCode}`,
    ``,
    `--- STDOUT ---`,
    redactSecrets(proc.stdout || ''),
    `--- STDERR ---`,
    redactSecrets(proc.stderr || ''),
    ``,
  ].join('\n');
  fs.writeFileSync(logAbsPath, logBody, 'utf8');

  const record = {
    check: checkName,
    command: cmdStr,
    exitCode,
    round: roundNum,
    headSha,
    treeHash: state.frozenTreeHash || null,
    freezeConsistent: postFreezeCheck ? postFreezeCheck.ok : null,
    logPath: logRelPath,
    startedAt,
    finishedAt,
  };
  // 並列実行時のロストアップデートを防ぐため、保存直前に最新状態を再読み込みする
  const latestState = readState(repoRoot, config, state.taskId) || state;
  const runs = Array.isArray(latestState.verificationRuns)
    ? [...latestState.verificationRuns, record]
    : [record];
  writeState(repoRoot, config, {
    ...latestState,
    verificationRuns: runs,
  });
  appendAuditLog(repoRoot, config, state.taskId, {
    event: 'verify-run',
    check: checkName,
    exitCode,
    freezeConsistent: postFreezeCheck ? postFreezeCheck.ok : null,
    logPath: logRelPath,
  });

  if (exitCode !== 0) {
    printResult(
      {
        ok: false,
        ...record,
        message: `検証コマンド "${checkName}" が終了コード ${exitCode} で失敗しました (Log: ${logRelPath})。`,
      },
      asJson,
      true
    );
    process.exitCode = 1;
    return;
  }

  const freezeWarn =
    postFreezeCheck && !postFreezeCheck.ok
      ? `\n[警告] 検証実行後に凍結スナップショット不一致を検出しました (${postFreezeCheck.reason})。テスト実行で未追跡の一時ファイルやキャッシュが生成されていないか確認してください。`
      : '';
  printResult(
    {
      ok: true,
      ...record,
      message: `検証コマンド "${checkName}" 成功 (ExitCode: 0, Log: ${logRelPath})${freezeWarn}`,
    },
    asJson
  );
}

function cmdCleanupDiff(repoRoot, config, flags, asJson) {
  const taskId = flags['task-id'] ? sanitizeTaskId(flags['task-id']) : readActiveTaskId(repoRoot, config);
  const res = cleanupReviewDiff(repoRoot, config, taskId);
  if (taskId) {
    appendAuditLog(repoRoot, config, taskId, {
      event: 'cleanup-diff',
      ...res,
    });
  }
  if (!res.ok) {
    printResult(
      {
        ok: false,
        ...res,
        message: `review.diff の削除後に残存が検出されました: ${res.remaining.join(', ')}`,
      },
      asJson,
      true
    );
    process.exitCode = 1;
    return;
  }
  printResult(
    {
      ok: true,
      ...res,
      message:
        res.deleted.length > 0
          ? `review.diff を削除しました: ${res.deleted.join(', ')}`
          : '残存している review.diff はありません。',
    },
    asJson
  );
}

function cmdRelease(repoRoot, config, flags, asJson) {
  let state = requireTaskState(repoRoot, config, flags['task-id']);
  const pushOnly = Boolean(flags['push-only']);
  const dryRun = Boolean(flags['dry-run']);

  if (!pushOnly) {
    const gateE = validateGate(repoRoot, config, state, 'E');
    if (!gateE.ok) {
      const out = {
        ok: false,
        gate: 'E',
        taskId: state.taskId,
        errors: gateE.errors,
        message: `Gate E 未合格のため release をブロックしました:\n- ${gateE.errors.join('\n- ')}`,
      };
      printResult(out, asJson, true);
      process.exitCode = 1;
      return;
    }
    if (!dryRun) {
      state = writeState(repoRoot, config, {
        ...state,
        currentGate: 'F',
        gates: {
          ...(state.gates || {}),
          preflight: 'passed',
          A: 'passed',
          B: 'passed',
          C: 'passed',
          D: 'passed',
          E: 'passed',
        },
      });
    }
  }

  const res = executeRelease(repoRoot, config, state, {
    commitMessage: typeof flags['commit-message'] === 'string' ? flags['commit-message'] : '',
    remote: typeof flags.remote === 'string' ? flags.remote : state.targetRemote,
    branch: typeof flags.branch === 'string' ? flags.branch : state.targetBranch,
    dryRun,
    pushOnly,
  });

  appendAuditLog(repoRoot, config, state.taskId, {
    event: dryRun ? 'release-dry-run' : pushOnly ? 'release-push-only' : 'release',
    ok: res.ok,
    blocked: Boolean(res.blocked),
    branch: res.branch || res.targetBranch,
    commitSha: res.commitSha || null,
    reason: res.reason || null,
  });

  if (!res.ok) {
    printResult(
      {
        ...res,
        message: res.reason || 'release に失敗しました。',
      },
      asJson,
      true
    );
    process.exitCode = 1;
    return;
  }

  printResult(
    {
      ...res,
      message: dryRun
        ? `[DRY-RUN] 納品検証 OK | Branch=${res.targetBranch} | Remote=${res.remote} | Files=${res.targetFiles.length}`
        : `Gate F 完了: ${res.remote}/${res.branch} へコミット・プッシュしました (SHA: ${res.commitSha}, review.diff 削除済み)`,
    },
    asJson
  );
}

function cmdBlock(repoRoot, config, flags, asJson) {
  const state = requireTaskState(repoRoot, config, flags['task-id']);
  const reason = typeof flags.reason === 'string' ? flags.reason.trim() : '';
  if (!reason) {
    throw new Error('block には --reason "<理由>" の指定が必須です。');
  }
  const updated = writeState(repoRoot, config, {
    ...state,
    status: 'BLOCKED',
    blockedReason: reason,
    blockedAt: new Date().toISOString(),
  });
  appendAuditLog(repoRoot, config, state.taskId, {
    event: 'block',
    reason,
  });
  printResult(
    {
      ok: true,
      taskId: state.taskId,
      status: updated.status,
      reason,
      message: `タスク "${state.taskId}" を BLOCKED 状態にしました。理由: ${reason}`,
    },
    asJson
  );
}

function cmdResume(repoRoot, config, flags, asJson) {
  const state = requireTaskState(repoRoot, config, flags['task-id']);
  if (state.status === 'COMPLETED') {
    throw new Error(`タスク "${state.taskId}" は既に COMPLETED のため resume できません。`);
  }
  if (state.status === 'ESCALATED' && !flags.force) {
    throw new Error(
      `タスク "${state.taskId}" は ESCALATED（人間エスカレーション済み）のため自動再開できません。人間の確認・指示後に再開する場合は "--force" を明示指定してください。`
    );
  }

  const prevMaxCycles = state.maxRemediationCycles || config.maxRemediationCycles || 3;
  const currentCycles = state.cycleCount || 0;
  let extraCycles = 0;

  if (flags['extra-cycles'] !== undefined) {
    if (!flags.force) {
      throw new Error(
        '修正サイクル上限を拡張する --extra-cycles は、人間の確認・指示を前提とした "--force" との併用が必須です。'
      );
    }
    const rawExtra = String(flags['extra-cycles']).trim();
    if (!/^\d+$/.test(rawExtra)) {
      throw new Error(`--extra-cycles には 1 以上の整数を指定してください (指定値: "${rawExtra}")。`);
    }
    extraCycles = Number.parseInt(rawExtra, 10);
    if (!Number.isSafeInteger(extraCycles) || extraCycles < 1) {
      throw new Error(`--extra-cycles には 1 以上の安全な整数を指定してください (指定値: "${rawExtra}")。`);
    }
  }

  const nextMaxCycles = prevMaxCycles + extraCycles;
  const updated = writeState(repoRoot, config, {
    ...state,
    status: 'IN_PROGRESS',
    blockedReason: null,
    maxRemediationCycles: nextMaxCycles,
    stopGateContinuations: 0,
    lastStopGateKey: null,
    repeatedStopGateCount: 0,
    gateFailureStreak: { gate: null, count: 0, lastError: null },
    resumedAt: new Date().toISOString(),
  });
  writeActivePointer(repoRoot, config, state.taskId);
  appendAuditLog(repoRoot, config, state.taskId, {
    event: 'resume',
    force: Boolean(flags.force),
    cycleCount: currentCycles,
    extraCycles,
    previousMaxRemediationCycles: prevMaxCycles,
    maxRemediationCycles: nextMaxCycles,
  });

  const cycleNote =
    extraCycles > 0
      ? ` | 修正枠: ${currentCycles}/${nextMaxCycles} (+${extraCycles})`
      : '';
  printResult(
    {
      ok: true,
      taskId: state.taskId,
      status: updated.status,
      currentGate: updated.currentGate,
      cycleCount: currentCycles,
      extraCycles,
      maxRemediationCycles: nextMaxCycles,
      message: `タスク "${state.taskId}" を IN_PROGRESS に復帰しました (Gate: ${updated.currentGate}${cycleNote})。`,
    },
    asJson
  );
}

function cmdEscalate(repoRoot, config, flags, asJson) {
  const state = requireTaskState(repoRoot, config, flags['task-id']);
  const reason = typeof flags.reason === 'string' ? flags.reason.trim() : '';
  if (!reason) {
    throw new Error('escalate には --reason "<理由>" の指定が必須です。');
  }
  const updated = writeState(repoRoot, config, {
    ...state,
    status: 'ESCALATED',
    escalatedReason: reason,
    escalatedAt: new Date().toISOString(),
  });
  appendAuditLog(repoRoot, config, state.taskId, {
    event: 'escalate',
    reason,
  });
  printResult(
    {
      ok: true,
      taskId: state.taskId,
      status: updated.status,
      reason,
      message: `タスク "${state.taskId}" を人間エスカレーション (ESCALATED) 状態にしました。理由: ${reason}`,
    },
    asJson
  );
}

function main() {
  const { subcommand, flags } = parseArgs(process.argv.slice(2));
  const asJson = Boolean(flags.json);

  if (flags.help || !subcommand) {
    printHelp();
    process.exitCode = flags.help ? 0 : 1;
    return;
  }

  const repoHint = typeof flags.repo === 'string' ? flags.repo : process.cwd();
  const repoRoot = resolveRepoRoot(repoHint);
  const config = loadConfig(repoRoot);

  switch (subcommand) {
    case 'init':
      cmdInit(repoRoot, config, flags, asJson);
      break;
    case 'status':
      cmdStatus(repoRoot, config, flags, asJson);
      break;
    case 'prepare-branch':
      cmdPrepareBranch(repoRoot, config, flags, asJson);
      break;
    case 'gate-check':
      cmdGateCheck(repoRoot, config, flags, asJson);
      break;
    case 'freeze':
      cmdFreeze(repoRoot, config, flags, asJson);
      break;
    case 'verify-freeze':
      cmdVerifyFreeze(repoRoot, config, flags, asJson);
      break;
    case 'unfreeze':
      cmdUnfreeze(repoRoot, config, flags, asJson);
      break;
    case 'verify-run':
      cmdVerifyRun(repoRoot, config, flags, asJson);
      break;
    case 'cleanup-diff':
      cmdCleanupDiff(repoRoot, config, flags, asJson);
      break;
    case 'release':
      cmdRelease(repoRoot, config, flags, asJson);
      break;
    case 'block':
      cmdBlock(repoRoot, config, flags, asJson);
      break;
    case 'resume':
      cmdResume(repoRoot, config, flags, asJson);
      break;
    case 'escalate':
      cmdEscalate(repoRoot, config, flags, asJson);
      break;
    default:
      throw new Error(`未知のサブコマンドです: ${subcommand} (--help で一覧を確認してください)`);
  }
}

try {
  main();
} catch (err) {
  const asJson = process.argv.includes('--json');
  const message = err instanceof Error ? err.message : String(err);
  printResult({ ok: false, error: message, message }, asJson, true);
  process.exitCode = 1;
}
