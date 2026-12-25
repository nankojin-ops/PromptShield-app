import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  getArtifactsRoot,
  getTaskDir,
  resolveGitPath,
  runGit,
  sanitizeTaskId,
  sha256File,
  sha256Text,
  toPosixPath,
  writeState,
} from './common.mjs';
import { detectSecretsInDiff, findReviewDiffFiles, isBlockedStagePath } from './policy.mjs';

/**
 * `git status --porcelain=v1 -z -uall` のバイナリ出力を正確にパースする。
 * リネーム・コピーの2トークン形式にも対応する。
 */
export function parsePorcelainZ(bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr || ''), 'utf8');
  if (buf.length === 0) {
    return [];
  }
  const tokens = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) {
      tokens.push(buf.subarray(start, i).toString('utf8'));
      start = i + 1;
    }
  }
  if (start < buf.length) {
    tokens.push(buf.subarray(start).toString('utf8'));
  }

  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.length < 4) {
      continue;
    }
    const status = token.slice(0, 2);
    const filePath = toPosixPath(token.slice(3));
    let origPath = null;
    if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') {
      if (i + 1 < tokens.length) {
        origPath = toPosixPath(tokens[i + 1]);
        i += 1;
      }
    }
    entries.push({ status, path: filePath, origPath });
  }
  return entries;
}

export function hasHeadCommit(repoRoot) {
  const res = runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
  return res.ok;
}

export function getHeadSha(repoRoot) {
  const res = runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
  return res.ok ? res.stdout.trim() : 'UNBORN';
}

export function getCurrentBranchInfo(repoRoot) {
  const res = runGit(repoRoot, ['symbolic-ref', '--short', '-q', 'HEAD'], { allowFailure: true });
  if (res.ok && res.stdout.trim()) {
    return { branch: res.stdout.trim(), detached: false };
  }
  return { branch: null, detached: true };
}

function getFileDigest(repoRoot, relPosixPath) {
  const absPath = path.resolve(repoRoot, relPosixPath);
  try {
    if (!fs.existsSync(absPath)) {
      return 'DELETED';
    }
    const st = fs.statSync(absPath);
    if (st.isFile()) {
      return sha256File(absPath);
    }
    if (st.isDirectory()) {
      return 'DIR';
    }
    return 'OTHER';
  } catch {
    return 'UNREADABLE';
  }
}

function isHarnessArtifactPath(relPosixPath, config) {
  const artifactsPrefix = `${toPosixPath(config?.artifactsRoot || 'artifacts/agent-quality').replace(/\/+$/, '')}/`;
  const clean = toPosixPath(relPosixPath).replace(/^\.\//, '');
  return clean === artifactsPrefix.slice(0, -1) || clean.startsWith(artifactsPrefix);
}

function isReviewDiffPath(relPosixPath) {
  const clean = toPosixPath(relPosixPath).replace(/^\.\//, '');
  return /(^|\/)review\.diff$/i.test(clean);
}

/**
 * タスク開始時の未コミット変更（ユーザー既存変更）を記録する。
 */
export function snapshotDirtyFiles(repoRoot, config) {
  const res = runGit(repoRoot, ['status', '--porcelain=v1', '-z', '-uall'], {
    rawBuffer: true,
    allowFailure: true,
  });
  if (!res.ok) {
    return {};
  }
  const entries = parsePorcelainZ(res.stdout);
  const map = {};
  for (const entry of entries) {
    if (isHarnessArtifactPath(entry.path, config) || isReviewDiffPath(entry.path)) {
      continue;
    }
    map[entry.path] = {
      status: entry.status,
      sha256: getFileDigest(repoRoot, entry.path),
    };
  }
  return map;
}

function readLinesSet(filePath) {
  if (!fs.existsSync(filePath)) {
    return new Set();
  }
  const content = fs.readFileSync(filePath, 'utf8');
  return new Set(
    content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
  );
}

/**
 * review.diff および品質記録フォルダの除外設定を .gitignore（または既存変更時は .git/info/exclude）へ冪等に適用する。
 */
export function ensureGitignoreProtection(repoRoot, config, existingDirtyFiles = {}, options = {}) {
  const { dryRun = false } = options;
  const entries = config?.gitignoreEntries || ['review.diff', '**/review.diff', 'artifacts/agent-quality/'];
  const rootGitignore = path.join(repoRoot, '.gitignore');
  const gitExcludeAbs = resolveGitPath(repoRoot, 'info/exclude');

  const existingPatterns = new Set([...readLinesSet(rootGitignore), ...readLinesSet(gitExcludeAbs)]);
  const missing = entries.filter((item) => !existingPatterns.has(item.trim()));

  const gitignoreWasDirty = Object.prototype.hasOwnProperty.call(existingDirtyFiles || {}, '.gitignore');
  const hasGitMeta = fs.existsSync(path.join(repoRoot, '.git'));
  const useExclude = gitignoreWasDirty && hasGitMeta;
  const targetRel = useExclude ? '.git/info/exclude' : '.gitignore';
  const targetAbs = useExclude ? gitExcludeAbs : rootGitignore;

  if (missing.length === 0) {
    return {
      target: targetRel,
      modified: false,
      addedEntries: [],
    };
  }

  if (dryRun) {
    return {
      target: targetRel,
      modified: true,
      addedEntries: missing,
      dryRun: true,
    };
  }

  fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
  const prev = fs.existsSync(targetAbs) ? fs.readFileSync(targetAbs, 'utf8') : '';
  const needsLeadingNewline = prev.length > 0 && !prev.endsWith('\n');
  const headerNeeded = !prev.includes('# Antigravity Quality Harness (auto-managed)');
  const blockLines = [];
  if (headerNeeded) {
    blockLines.push('# Antigravity Quality Harness (auto-managed)');
  }
  for (const m of missing) {
    blockLines.push(m);
  }
  const appendText = `${needsLeadingNewline ? '\n' : ''}${blockLines.join('\n')}\n`;
  fs.appendFileSync(targetAbs, appendText, 'utf8');

  return {
    target: targetRel,
    modified: true,
    addedEntries: missing,
  };
}

/**
 * 現在の作業ツリーから、ハーネス管理ディレクトリ・review.diff・未変更の既存dirtyファイルを除いた
 * 「今回のタスクで変更されたファイル一覧」を収集する。
 */
export function collectTaskChangedFiles(repoRoot, config, state) {
  const res = runGit(repoRoot, ['status', '--porcelain=v1', '-z', '-uall'], {
    rawBuffer: true,
  });
  const entries = parsePorcelainZ(res.stdout);
  const existingDirty = state?.existingDirtyFiles || {};

  const taskFiles = [];
  const preservedDirtyFiles = [];
  const mutatedExistingDirtyFiles = [];

  for (const entry of entries) {
    if (isHarnessArtifactPath(entry.path, config) || isReviewDiffPath(entry.path)) {
      continue;
    }

    const digest = getFileDigest(repoRoot, entry.path);
    const prevDirty = existingDirty[entry.path];

    if (prevDirty && prevDirty.sha256 === digest) {
      preservedDirtyFiles.push(entry.path);
      continue;
    }
    if (prevDirty && prevDirty.sha256 !== digest) {
      mutatedExistingDirtyFiles.push(entry.path);
    }

    taskFiles.push({
      path: entry.path,
      status: entry.status,
      origPath: entry.origPath,
      sha256: digest,
    });
  }

  taskFiles.sort((a, b) => a.path.localeCompare(b.path));
  return {
    taskFiles,
    preservedDirtyFiles,
    mutatedExistingDirtyFiles,
  };
}

export function computeTreeHash(headSha, changedEntries) {
  const lines = [`HEAD:${headSha}`];
  const sorted = [...changedEntries].sort((a, b) => a.path.localeCompare(b.path));
  for (const item of sorted) {
    lines.push(`${item.status}|${item.path}|${item.sha256}`);
  }
  return sha256Text(lines.join('\n'));
}

function formatNewFileUnifiedDiff(repoRoot, relPosixPath) {
  const absPath = path.resolve(repoRoot, relPosixPath);
  if (!fs.existsSync(absPath)) {
    return '';
  }
  const st = fs.statSync(absPath);
  if (!st.isFile()) {
    return '';
  }
  const buf = fs.readFileSync(absPath);
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  if (sample.includes(0)) {
    return `diff --git a/${relPosixPath} b/${relPosixPath}\nnew file mode 100644\nBinary files /dev/null and b/${relPosixPath} differ\n`;
  }
  const text = buf.toString('utf8');
  if (text.length === 0) {
    return `diff --git a/${relPosixPath} b/${relPosixPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPosixPath}\n`;
  }
  const hasTrailingNewline = text.endsWith('\n');
  const normalized = text.replace(/\r\n/g, '\n');
  const rawLines = normalized.split('\n');
  if (hasTrailingNewline) {
    rawLines.pop();
  }
  const header = [
    `diff --git a/${relPosixPath} b/${relPosixPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relPosixPath}`,
    `@@ -0,0 +1,${rawLines.length} @@`,
  ];
  const body = rawLines.map((l) => `+${l}`);
  if (!hasTrailingNewline) {
    body.push('\\ No newline at end of file');
  }
  return `${header.concat(body).join('\n')}\n`;
}

/**
 * トラック済み差分と新規未追跡ファイルを統合した unified diff を生成する（Windows非依存）。
 */
export function generateReviewDiff(repoRoot, changedEntries) {
  const headExists = hasHeadCommit(repoRoot);
  const trackedPaths = [];
  const untrackedOrUnbornPaths = [];

  for (const item of changedEntries) {
    if (item.status === '??' || !headExists) {
      untrackedOrUnbornPaths.push(item.path);
    } else {
      trackedPaths.push(item.path);
      if (item.origPath) {
        trackedPaths.push(item.origPath);
      }
    }
  }

  const chunks = [];
  if (trackedPaths.length > 0) {
    const uniqueTracked = [...new Set(trackedPaths)];
    const diffRes = runGit(repoRoot, ['diff', 'HEAD', '--', ...uniqueTracked], {
      allowFailure: true,
    });
    if (diffRes.ok && diffRes.stdout) {
      chunks.push(diffRes.stdout);
    }
  }

  for (const relPath of untrackedOrUnbornPaths) {
    const udiff = formatNewFileUnifiedDiff(repoRoot, relPath);
    if (udiff) {
      chunks.push(udiff);
    }
  }

  return chunks.map((c) => (c.endsWith('\n') ? c : `${c}\n`)).join('');
}

/**
 * 現在のタスク変更を凍結し、review.diff とスナップショットハッシュを記録する。
 */
export function freezeSnapshot(repoRoot, config, state) {
  const taskId = sanitizeTaskId(state.taskId);
  const taskDir = getTaskDir(repoRoot, config, taskId);
  fs.mkdirSync(taskDir, { recursive: true });

  const headSha = getHeadSha(repoRoot);
  const collected = collectTaskChangedFiles(repoRoot, config, state);
  const treeHash = computeTreeHash(headSha, collected.taskFiles);
  const diffText = generateReviewDiff(repoRoot, collected.taskFiles);
  const reviewDiffPath = path.join(taskDir, 'review.diff');
  fs.writeFileSync(reviewDiffPath, diffText, 'utf8');
  const diffSha256 = sha256Text(diffText);
  const frozenOrigPaths = [
    ...new Set(collected.taskFiles.map((f) => f.origPath).filter(Boolean)),
  ];

  const nextState = writeState(repoRoot, config, {
    ...state,
    frozen: true,
    frozenAt: new Date().toISOString(),
    frozenHead: headSha,
    frozenTreeHash: treeHash,
    frozenDiffSha256: diffSha256,
    frozenFiles: collected.taskFiles.map((f) => f.path),
    frozenOrigPaths,
    preservedDirtyFiles: collected.preservedDirtyFiles,
    mutatedExistingDirtyFiles: collected.mutatedExistingDirtyFiles,
  });

  return {
    state: nextState,
    reviewDiffPath: toPosixPath(path.relative(repoRoot, reviewDiffPath)),
    headSha,
    treeHash,
    diffSha256,
    fileCount: collected.taskFiles.length,
    files: collected.taskFiles.map((f) => f.path),
    preservedDirtyFiles: collected.preservedDirtyFiles,
    mutatedExistingDirtyFiles: collected.mutatedExistingDirtyFiles,
  };
}

/**
 * 現在の作業ツリーが凍結スナップショットと一致しているか検証する。
 */
export function verifyFreeze(repoRoot, config, state) {
  if (!state?.frozenTreeHash || !state?.frozenHead) {
    return {
      ok: false,
      reason: '凍結スナップショットがまだ作成されていません (harness.mjs freeze 未実行)。',
    };
  }
  const currentHead = getHeadSha(repoRoot);
  if (currentHead !== state.frozenHead) {
    return {
      ok: false,
      reason: `HEADが凍結時点 (${state.frozenHead}) から ${currentHead} に変化しています。`,
    };
  }
  const collected = collectTaskChangedFiles(repoRoot, config, state);
  const currentTreeHash = computeTreeHash(currentHead, collected.taskFiles);
  if (currentTreeHash !== state.frozenTreeHash) {
    const frozenSet = new Set(state.frozenFiles || []);
    const currentSet = new Set(collected.taskFiles.map((f) => f.path));
    const added = [...currentSet].filter((p) => !frozenSet.has(p));
    const removed = [...frozenSet].filter((p) => !currentSet.has(p));
    return {
      ok: false,
      reason: `凍結時点のファイル状態 (treeHash: ${state.frozenTreeHash}) と現在の状態 (${currentTreeHash}) が一致しません。`,
      addedFiles: added,
      removedFiles: removed,
      currentFiles: collected.taskFiles.map((f) => f.path),
    };
  }
  return {
    ok: true,
    headSha: currentHead,
    treeHash: currentTreeHash,
    fileCount: collected.taskFiles.length,
    files: collected.taskFiles.map((f) => f.path),
  };
}

/**
 * review.diff を物理削除し、万一 Git index に追跡されていれば除外する。
 */
export function cleanupReviewDiff(repoRoot, config, taskId) {
  const deleted = [];
  const candidates = new Set();

  if (taskId) {
    candidates.add(path.join(getTaskDir(repoRoot, config, taskId), 'review.diff'));
  }
  for (const rel of findReviewDiffFiles(repoRoot, config)) {
    candidates.add(path.resolve(repoRoot, rel));
  }

  for (const absPath of candidates) {
    if (fs.existsSync(absPath)) {
      fs.unlinkSync(absPath);
      deleted.push(toPosixPath(path.relative(repoRoot, absPath)));
    }
  }

  // Git index上に万一review.diffが載っていればアンステージ
  const trackedRes = runGit(repoRoot, ['ls-files', '--', 'review.diff', '**/review.diff'], {
    allowFailure: true,
  });
  const untrackedFromIndex = [];
  if (trackedRes.ok && trackedRes.stdout.trim()) {
    const trackedList = trackedRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const rel of trackedList) {
      runGit(repoRoot, ['rm', '--cached', '--ignore-unmatch', '--', rel], { allowFailure: true });
      untrackedFromIndex.push(rel);
    }
  }

  const remaining = findReviewDiffFiles(repoRoot, config);
  return {
    ok: remaining.length === 0,
    deleted,
    untrackedFromIndex,
    remaining,
  };
}

function branchExists(repoRoot, branchName) {
  const res = runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], {
    allowFailure: true,
  });
  return res.ok;
}

/**
 * ハイブリッドブランチ方針に基づき納品用ブランチを準備する。
 * - 明示指定があればそのブランチ（保護ブランチは拒否）
 * - 保護ブランチ(main/master)またはdetached HEAD上なら agent/<task-id> を作成
 * - 既に作業ブランチ上ならそのまま維持
 */
export function prepareDeliveryBranch(repoRoot, config, state, requestedBranch = '', options = {}) {
  const { dryRun = false } = options;
  const protectedList = config?.protectedBranches || ['main', 'master'];
  const current = getCurrentBranchInfo(repoRoot);

  if (requestedBranch) {
    const cleanTarget = requestedBranch.trim();
    if (protectedList.includes(cleanTarget)) {
      throw new Error(`保護ブランチ "${cleanTarget}" を納品先ブランチとして指定することはできません。`);
    }
    const existedBefore = branchExists(repoRoot, cleanTarget);
    if (!dryRun && current.branch !== cleanTarget) {
      if (existedBefore) {
        runGit(repoRoot, ['checkout', cleanTarget]);
      } else {
        runGit(repoRoot, ['checkout', '-b', cleanTarget]);
      }
    }
    return {
      branch: cleanTarget,
      created: !existedBefore,
      switched: current.branch !== cleanTarget,
      previousBranch: current.branch || 'DETACHED',
      strategy: 'explicit',
    };
  }

  if (!current.detached && current.branch && !protectedList.includes(current.branch)) {
    return {
      branch: current.branch,
      created: false,
      switched: false,
      previousBranch: current.branch,
      strategy: 'keep-feature-branch',
    };
  }

  const baseName = `${config?.branchPrefix || 'agent/'}${sanitizeTaskId(state.taskId)}`;
  let candidate = baseName;
  let suffix = 2;
  while (branchExists(repoRoot, candidate)) {
    candidate = `${baseName}-${suffix}`;
    suffix += 1;
  }

  if (!dryRun) {
    runGit(repoRoot, ['checkout', '-b', candidate]);
  }
  return {
    branch: candidate,
    created: true,
    switched: true,
    previousBranch: current.branch || 'DETACHED',
    strategy: 'auto-branch-from-protected',
  };
}

function appendGateFToAcceptance(repoRoot, config, taskId, info) {
  const accPath = path.join(getTaskDir(repoRoot, config, taskId), 'acceptance.md');
  if (!fs.existsSync(accPath)) {
    return;
  }
  const section = [
    '',
    '## Gate F: Release & GitHub Delivery',
    `- Delivery branch: ${info.branch}`,
    `- Commit SHA: ${info.commitSha}`,
    `- Remote: ${info.remote}`,
    `- Remote push verified: Yes (${info.remoteSha})`,
    `- review.diff deleted: Yes (remaining: ${info.cleanupRemainingCount})`,
    `- .gitignore / exclude verified: Yes (${info.gitignoreTarget})`,
    `- Delivered at: ${info.pushedAt}`,
    '',
  ].join('\n');

  const existing = fs.readFileSync(accPath, 'utf8');
  const marker = '## Gate F: Release & GitHub Delivery';
  const idx = existing.indexOf(marker);
  const nextContent =
    idx >= 0 ? `${existing.slice(0, idx).trimEnd()}\n${section}` : `${existing.trimEnd()}\n${section}`;
  fs.writeFileSync(accPath, nextContent, 'utf8');
}

/**
 * Gate F: 検証確認 → 事前禁止パス＆シークレット検査（副作用前）→ review.diff物理削除 →
 * .gitignore確認 → ブランチ準備 → 一時インデックス限定コミット（既存index非破壊）→
 * プッシュ → リモート反映確認。
 */
export function executeRelease(repoRoot, config, state, options = {}) {
  const {
    commitMessage = '',
    remote = state?.targetRemote || config?.defaultRemote || 'origin',
    branch = state?.targetBranch || '',
    dryRun = false,
    pushOnly = false,
  } = options;

  let workingState = state;
  let commitSha = workingState?.release?.commitSha || '';
  let targetBranch = workingState?.release?.branch || branch || '';

  if (pushOnly) {
    if (!commitSha) {
      throw new Error('--push-only を実行するには既存のローカルコミットSHAが必要です。先に通常 release を実行してください。');
    }
    const cur = getCurrentBranchInfo(repoRoot);
    targetBranch = targetBranch || cur.branch;
    if (!targetBranch) {
      throw new Error('プッシュ対象のブランチ名を特定できません。--branch を指定してください。');
    }
    const protectedList = config?.protectedBranches || ['main', 'master'];
    if (protectedList.includes(targetBranch)) {
      throw new Error(`保護ブランチ "${targetBranch}" への --push-only は禁止されています。`);
    }
    // 競合解消 (git pull --rebase / merge) によりローカルHEAD SHAが更新されていた場合は最新HEADを採用する
    const currentHead = getHeadSha(repoRoot);
    if (currentHead && currentHead !== 'UNBORN' && currentHead !== commitSha) {
      commitSha = currentHead;
    }
    const cleanupRes = cleanupReviewDiff(repoRoot, config, workingState.taskId);
    if (!cleanupRes.ok) {
      throw new Error(`review.diff が削除できませんでした: ${cleanupRes.remaining.join(', ')}`);
    }
  } else {
    // 1. 凍結スナップショット一致検証（副作用前）
    const freezeCheck = verifyFreeze(repoRoot, config, workingState);
    if (!freezeCheck.ok) {
      throw new Error(`凍結スナップショット検証に失敗しました: ${freezeCheck.reason}`);
    }

    // 2. .gitignore / .git/info/exclude の変更予定を事前確認（dry-run）
    const giPlan = ensureGitignoreProtection(
      repoRoot,
      config,
      workingState.existingDirtyFiles || {},
      { dryRun: true }
    );

    // 3. ステージ対象ファイル構築（タスク変更ファイルのみ、既存dirtyや品質記録は除外）
    const existingDirty = workingState.existingDirtyFiles || {};
    const collected = collectTaskChangedFiles(repoRoot, config, workingState);
    const targetFilesSet = new Set(workingState.frozenFiles || []);
    const origPaths = workingState.frozenOrigPaths || [];
    if (giPlan.modified && giPlan.target === '.gitignore') {
      targetFilesSet.add('.gitignore');
    }

    const filterTarget = (rel) => {
      if (isHarnessArtifactPath(rel, config) || isReviewDiffPath(rel)) {
        return false;
      }
      if (
        Object.prototype.hasOwnProperty.call(existingDirty, rel) &&
        !(workingState.mutatedExistingDirtyFiles || []).includes(rel)
      ) {
        return false;
      }
      return true;
    };

    const targetFiles = [...targetFilesSet].filter(filterTarget);
    const stageOrigPaths = origPaths.filter(filterTarget);

    if (targetFiles.length === 0) {
      throw new Error('コミット対象となるタスク変更ファイルがありません。');
    }

    for (const rel of targetFiles) {
      const check = isBlockedStagePath(rel, config);
      if (check.blocked) {
        throw new Error(
          `機密または禁止対象ファイル "${rel}" (pattern: ${check.pattern}) はコミットできません。除外してください。`
        );
      }
    }

    // 4. ブランチ戦略の事前検証（まだ checkout しない）
    const branchPlan = prepareDeliveryBranch(repoRoot, config, workingState, branch, { dryRun: true });
    targetBranch = branchPlan.branch;

    const finalCommitMessage =
      String(commitMessage || '').trim() ||
      `chore(${workingState.taskId}): 品質ゲート通過済み変更を適用`;

    if (dryRun) {
      const remoteUrlRes = runGit(repoRoot, ['remote', 'get-url', remote], { allowFailure: true });
      return {
        ok: true,
        dryRun: true,
        taskId: workingState.taskId,
        targetBranch,
        branchStrategy: branchPlan.strategy,
        remote,
        remoteUrl: remoteUrlRes.ok ? remoteUrlRes.stdout.trim() : '(未設定)',
        targetFiles,
        preservedDirtyFiles: collected.preservedDirtyFiles,
        commitMessage: finalCommitMessage,
        plannedCleanupTargets: findReviewDiffFiles(repoRoot, config),
      };
    }

    // 5. 一時インデックス（GIT_INDEX_FILE）を用いた副作用前の事前ステージング＆シークレット検査
    //    ユーザーの既存 .git/index（事前 git add 済みファイル）に一切触れず、
    //    失敗時も review.diff 削除・ブランチ切替・.gitignore 変更を行わずに安全中断する。
    const tmpIndexPath = path.join(
      os.tmpdir(),
      `agy-release-idx-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
    );
    const tmpEnv = { GIT_INDEX_FILE: tmpIndexPath };
    const headExists = hasHeadCommit(repoRoot);

    const buildAndScanTempIndex = (pathsToStage) => {
      fs.rmSync(tmpIndexPath, { force: true });
      if (headExists) {
        runGit(repoRoot, ['read-tree', 'HEAD'], { env: tmpEnv });
      }
      runGit(repoRoot, ['add', '-A', '--', ...pathsToStage], { env: tmpEnv });

      const stagedRes = runGit(repoRoot, ['diff', '--cached', '--name-only', '-z'], {
        rawBuffer: true,
        env: tmpEnv,
      });
      const stagedList = stagedRes.stdout
        .toString('utf8')
        .split('\0')
        .map((s) => toPosixPath(s.trim()))
        .filter(Boolean);

      if (stagedList.length === 0) {
        throw new Error('ステージング後の変更差分が空のためコミットできません。');
      }

      const allowedSet = new Set(pathsToStage.map((p) => toPosixPath(p)));
      const illegalStaged = stagedList.filter((p) => {
        if (!allowedSet.has(p)) {
          return true;
        }
        if (isBlockedStagePath(p, config).blocked) {
          return true;
        }
        if (
          Object.prototype.hasOwnProperty.call(existingDirty, p) &&
          !(workingState.mutatedExistingDirtyFiles || []).includes(p)
        ) {
          return true;
        }
        return false;
      });
      if (illegalStaged.length > 0) {
        throw new Error(
          `禁止または対象外ファイルがステージングされたため中断しました: ${illegalStaged.join(', ')}`
        );
      }

      const cachedDiffRes = runGit(repoRoot, ['diff', '--cached'], { env: tmpEnv });
      const secretHits = detectSecretsInDiff(cachedDiffRes.stdout);
      if (secretHits.length > 0) {
        const summary = secretHits.map((h) => `${h.type} (${h.file})`).join(', ');
        throw new Error(
          `コミット予定の差分に機密情報パターンが検出されたためステージを解除して中断しました: ${summary}`
        );
      }
      return stagedList;
    };

    let stagedFiles = [];
    try {
      // 副作用前の事前検証（まだ存在しない .gitignore 追記分を除く実変更をスキャン）
      const preScanPaths = [...new Set([...targetFiles, ...stageOrigPaths])].filter((rel) => {
        if (rel === '.gitignore' && giPlan.modified && !fs.existsSync(path.join(repoRoot, '.gitignore'))) {
          return false;
        }
        return true;
      });
      if (preScanPaths.length > 0) {
        buildAndScanTempIndex(preScanPaths);
      }

      // 6. 全事前検査に合格したため、副作用シーケンスを実行：
      //    review.diff 物理削除 → .gitignore / exclude 保護確定 → ブランチ準備
      const cleanupRes = cleanupReviewDiff(repoRoot, config, workingState.taskId);
      if (!cleanupRes.ok) {
        throw new Error(`review.diff が残存しています: ${cleanupRes.remaining.join(', ')}`);
      }

      const giRes = ensureGitignoreProtection(
        repoRoot,
        config,
        workingState.existingDirtyFiles || {},
        { dryRun: false }
      );

      const branchPrep = prepareDeliveryBranch(repoRoot, config, workingState, branch, { dryRun: false });
      targetBranch = branchPrep.branch;

      const finalStagePaths = [...new Set([...targetFiles, ...stageOrigPaths])];
      if (giRes.modified && giRes.target === '.gitignore' && !finalStagePaths.includes('.gitignore')) {
        finalStagePaths.push('.gitignore');
      }

      // 7. 最終一時インデックス構築・再検証 → コミット実行（UTF-8 stdin経由）
      stagedFiles = buildAndScanTempIndex(finalStagePaths);
      runGit(repoRoot, ['commit', '-F', '-'], {
        input: `${finalCommitMessage}\n`,
        env: tmpEnv,
      });
      commitSha = runGit(repoRoot, ['rev-parse', 'HEAD']).stdout.trim();

      // 8. 本物の .git/index を、コミット済みファイル分だけ新 HEAD と同期
      //    （ユーザーが事前 git add していた別ファイルのステージ状態はそのまま保持する）
      runGit(repoRoot, ['reset', 'HEAD', '--', ...stagedFiles], { allowFailure: true });
    } finally {
      fs.rmSync(tmpIndexPath, { force: true });
    }

    workingState = writeState(repoRoot, config, {
      ...workingState,
      frozen: false,
      release: {
        ...(workingState.release || {}),
        branch: targetBranch,
        remote,
        commitSha,
        commitMessage: finalCommitMessage,
        committedFiles: stagedFiles,
        committedAt: new Date().toISOString(),
      },
    });
  }

  // 9. リモート確認とプッシュ（--force 禁止）
  const remoteCheck = runGit(repoRoot, ['remote', 'get-url', remote], { allowFailure: true });
  if (!remoteCheck.ok || !remoteCheck.stdout.trim()) {
    const reason = `Gitリモート "${remote}" が設定されていません。ローカルコミット (${commitSha}) は完了しています。リモート登録後に "node .agents/harness/harness.mjs release --push-only --task-id ${workingState.taskId}" を実行してください。`;
    workingState = writeState(repoRoot, config, {
      ...workingState,
      status: 'BLOCKED',
      blockedReason: reason,
    });
    return {
      ok: false,
      blocked: true,
      taskId: workingState.taskId,
      branch: targetBranch,
      remote,
      commitSha,
      reason,
    };
  }

  const pushRes = runGit(repoRoot, ['push', '-u', remote, targetBranch], { allowFailure: true });
  if (!pushRes.ok) {
    const reason = `Gitプッシュ (${remote} ${targetBranch}) に失敗しました: ${pushRes.stderr.trim() || pushRes.stdout.trim()}。ローカルコミット (${commitSha}) は保持されています。認証・権限・競合を解消後に "node .agents/harness/harness.mjs release --push-only --task-id ${workingState.taskId}" を実行してください。`;
    workingState = writeState(repoRoot, config, {
      ...workingState,
      status: 'BLOCKED',
      blockedReason: reason,
    });
    return {
      ok: false,
      blocked: true,
      taskId: workingState.taskId,
      branch: targetBranch,
      remote,
      commitSha,
      reason,
    };
  }

  // 10. リモート反映確認
  const lsRemoteRes = runGit(
    repoRoot,
    ['ls-remote', remote, `refs/heads/${targetBranch}`],
    { allowFailure: true }
  );
  const remoteLine = lsRemoteRes.ok ? lsRemoteRes.stdout.trim().split(/\r?\n/)[0] || '' : '';
  const remoteSha = remoteLine.split(/\s+/)[0] || '';
  if (!remoteSha || remoteSha !== commitSha) {
    const reason = `リモートブランチ (${remote}/${targetBranch}) のSHA (${remoteSha || '不明'}) がローカルコミット (${commitSha}) と一致しませんでした。`;
    workingState = writeState(repoRoot, config, {
      ...workingState,
      status: 'BLOCKED',
      blockedReason: reason,
    });
    return {
      ok: false,
      blocked: true,
      taskId: workingState.taskId,
      branch: targetBranch,
      remote,
      commitSha,
      remoteSha,
      reason,
    };
  }

  const pushedAt = new Date().toISOString();
  const postCleanup = cleanupReviewDiff(repoRoot, config, workingState.taskId);
  const giTarget = workingState.gitignoreTarget || '.gitignore';

  appendGateFToAcceptance(repoRoot, config, workingState.taskId, {
    branch: targetBranch,
    commitSha,
    remote,
    remoteSha,
    cleanupRemainingCount: postCleanup.remaining.length,
    gitignoreTarget: giTarget,
    pushedAt,
  });

  workingState = writeState(repoRoot, config, {
    ...workingState,
    status: 'COMPLETED',
    currentGate: 'F',
    frozen: false,
    blockedReason: null,
    gates: {
      ...(workingState.gates || {}),
      F: 'passed',
    },
    release: {
      ...(workingState.release || {}),
      branch: targetBranch,
      remote,
      commitSha,
      remoteSha,
      pushedAt,
      reviewDiffDeleted: postCleanup.remaining.length === 0,
    },
  });

  return {
    ok: true,
    blocked: false,
    taskId: workingState.taskId,
    branch: targetBranch,
    remote,
    remoteUrl: remoteCheck.stdout.trim(),
    commitSha,
    remoteSha,
    pushedAt,
    committedFiles: workingState.release?.committedFiles || [],
    reviewDiffRemaining: postCleanup.remaining,
    status: workingState.status,
  };
}
