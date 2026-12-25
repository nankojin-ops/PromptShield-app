import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const HARNESS_ROOT = path.resolve(__dirname, '..');
const PACK_AGENTS_DIR = path.resolve(HARNESS_ROOT, '..');
const PACK_ROOT = path.resolve(PACK_AGENTS_DIR, '..');
const HARNESS_CLI = path.join(HARNESS_ROOT, 'harness.mjs');

function execGit(cwd, args, options = {}) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    input: options.input,
    stdio: [options.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C.UTF-8' },
  });
}

function runHarness(cwd, args, expectSuccess = true) {
  try {
    const stdout = execFileSync(
      process.execPath,
      [path.join(cwd, '.agents', 'harness', 'harness.mjs'), ...args, '--json'],
      {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      }
    );
    const parsed = JSON.parse(stdout.trim());
    if (!expectSuccess) {
      assert.fail(`Expected failure for [${args.join(' ')}], but got success: ${stdout}`);
    }
    return { status: 0, data: parsed, raw: stdout };
  } catch (err) {
    if (expectSuccess) {
      const stderr = err.stderr ? err.stderr.toString('utf8') : '';
      const stdout = err.stdout ? err.stdout.toString('utf8') : '';
      assert.fail(
        `Unexpected error for [${args.join(' ')}] (exit ${err.status}):\nSTDOUT: ${stdout}\nSTDERR: ${stderr}`
      );
    }
    const text = (err.stderr || err.stdout || '').toString('utf8').trim();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
    return { status: err.status ?? 1, data: parsed, raw: text };
  }
}

function runHook(agentsDir, hookRelPath, stdinPayload) {
  const stdout = execFileSync(process.execPath, [hookRelPath], {
    cwd: agentsDir,
    encoding: 'utf8',
    input: JSON.stringify(stdinPayload),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const trimmed = stdout.trim();
  return JSON.parse(trimmed);
}

function setupTempRepo(options = {}) {
  const { withRemote = true, baseBranch = 'main' } = options;
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-harness-test-'));
  const repoDir = path.join(baseDir, 'repo');
  const remoteDir = path.join(baseDir, 'remote.git');
  fs.mkdirSync(repoDir, { recursive: true });

  execGit(repoDir, ['init', '-b', baseBranch]);
  execGit(repoDir, ['config', 'user.name', 'Test Bot']);
  execGit(repoDir, ['config', 'user.email', 'test-bot@example.com']);

  fs.cpSync(path.join(PACK_ROOT, '.agents'), path.join(repoDir, '.agents'), { recursive: true });
  fs.cpSync(path.join(PACK_ROOT, 'TEMPLATES'), path.join(repoDir, 'TEMPLATES'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Sample Repo\n', 'utf8');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'index.js'), 'export const add = (a, b) => a + b;\n', 'utf8');

  execGit(repoDir, ['add', '.']);
  execGit(repoDir, ['commit', '-m', 'chore: initial commit']);

  if (withRemote) {
    fs.mkdirSync(remoteDir, { recursive: true });
    execGit(remoteDir, ['init', '--bare']);
    execGit(repoDir, ['remote', 'add', 'origin', remoteDir]);
    execGit(repoDir, ['push', '-u', 'origin', baseBranch]);
  }

  return {
    baseDir,
    repoDir,
    remoteDir,
    cleanup() {
      fs.rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

function fillValidPreflight(taskDir, taskId) {
  fs.writeFileSync(
    path.join(taskDir, 'task-brief.md'),
    `# Task Brief

- Task ID: ${taskId}
- Title: Add multiply function
- Requester / owner: user
- Date: 2026-11-25
- Risk level: Medium
- Target revision / initial working tree: HEAD
- Base branch: main
- Target delivery branch: agent/${taskId}
- Remote: origin

## Functional requirements
| Requirement ID | Requirement | Priority | Notes |
|---|---|---|---|
| REQ-001 | Provide multiply(a, b) | P1 | |

## Acceptance criteria
| Acceptance ID | Given / When / Then or measurable condition | Verification method |
|---|---|---|
| AC-001 | multiply(2, 3) returns 6 | unit test |
`,
    'utf8'
  );
}

function fillValidGateA(taskDir, taskId) {
  fs.writeFileSync(
    path.join(taskDir, 'design.md'),
    `# Architecture Decision / Design Record

- Task ID: ${taskId}
- Status: Approved
- Target scope: src/index.js

## Proposed architecture
Export multiply(a, b) alongside add(a, b) in src/index.js.

## Design challenge findings
| ID | Severity | Challenge | Resolution / rationale | Status |
|---|---|---|---|---|
| CHG-001 | P3 | Non-number inputs | Keep minimal JS semantics per REQ-001 | CLOSED |

## Acceptance criteria mapping
| Acceptance ID | Design element | Verification |
|---|---|---|
| AC-001 | src/index.js:multiply | unit test |
`,
    'utf8'
  );
}

function fillValidGateB(taskDir, taskId) {
  fs.writeFileSync(
    path.join(taskDir, 'task-plan.md'),
    `# Implementation Plan

- Task ID: ${taskId}
- Design status: Approved
- QA matrix status: Approved

| Task | Owner agent | Scope / files | Depends on | Contract | Done when | Tests |
|---|---|---|---|---|---|---|
| TASK-001 | implementer | src/index.js, src/index.test.js | - | multiply(a,b) | exports multiply and test passes | TST-001 |
`,
    'utf8'
  );

  fs.writeFileSync(
    path.join(taskDir, 'test-matrix.md'),
    `# QA Test Matrix

- Task ID: ${taskId}
- Designed before implementation: Yes
- Source-code-blind: Yes

| Test ID | Requirement / AC | Priority | Level | Preconditions | Input / Steps | Expected result | Automation / Notes |
|---|---|---|---|---|---|---|---|
| TST-001 | AC-001 | P1 | unit | clean module | multiply(2, 3) | returns 6 | node:test |
`,
    'utf8'
  );
}

function fillValidGateDE(taskDir, taskId, frozenHead, frozenTreeHash, round = 1, opts = {}) {
  const {
    codeVerdict = 'PASS',
    secVerdict = 'PASS',
    auditorVerdict = 'PASS',
    findingRows = '',
    acceptedRisks = '',
    finalVerdict = 'PASS',
  } = opts;

  fs.writeFileSync(
    path.join(taskDir, 'findings.md'),
    `# Review / QA Findings Register

- Task ID: ${taskId}
- Review round: ${round}
- Target revision: ${frozenHead}
- Frozen tree hash: ${frozenTreeHash}
- Frozen diff path: artifacts/agent-quality/${taskId}/review.diff
- code-reviewer verdict: ${codeVerdict}
- security-reviewer verdict: ${secVerdict}

| Issue ID | Source agent | Severity | Location | Reproduction / evidence | Impact | Root cause | Fix / disposition | Retest | Status |
|---|---|---|---|---|---|---|---|---|---|
${findingRows}

## Accepted risks
${acceptedRisks}
`,
    'utf8'
  );

  fs.writeFileSync(
    path.join(taskDir, 'verification.md'),
    `# Verification Evidence

- Task ID: ${taskId}
- Target revision: ${frozenHead}
- Frozen tree hash: ${frozenTreeHash}
- Environment: Node.js
- Auditor: verification-auditor
- Auditor verdict: ${auditorVerdict}

| Check | Command | Exit code | Pass | Fail | Skip | Log path | Result / notes |
|---|---|---:|---:|---:|---:|---|---|
| Unit tests | node --test src/index.test.js | 0 | 1 | 0 | 0 | logs/unit-round${round}.log | PASS |

## Acceptance criteria traceability
| AC ID | Test ID / manual check | Result | Evidence |
|---|---|---|---|
| AC-001 | TST-001 | PASS | unit-round${round}.log |
`,
    'utf8'
  );

  fs.writeFileSync(
    path.join(taskDir, 'acceptance.md'),
    `# Final Acceptance Report

- Task ID: ${taskId}
- Final revision: ${frozenHead}
- Frozen tree hash: ${frozenTreeHash}
- Review rounds: ${round}
- Final verdict: ${finalVerdict}

## Delivered changes
Added multiply function.
`,
    'utf8'
  );
}

test('1. init creates templates, isolates existing dirty files, and falls back to .git/info/exclude when .gitignore is dirty', () => {
  const env = setupTempRepo();
  try {
    // ユーザー既存未コミット変更を作成
    fs.writeFileSync(path.join(env.repoDir, 'user-wip.txt'), 'user wip content\n', 'utf8');

    const initRes = runHarness(env.repoDir, ['init', '--task-id', 'task-001', '--title', 'Test Init']);
    assert.equal(initRes.data.ok, true);
    assert.equal(initRes.data.existingDirtyFilesCount, 1);
    assert.equal(initRes.data.gitignoreTarget, '.gitignore');
    assert.equal(initRes.data.gitignoreModified, true);

    const giContent = fs.readFileSync(path.join(env.repoDir, '.gitignore'), 'utf8');
    assert.match(giContent, /^review\.diff$/m);
    assert.match(giContent, /^artifacts\/agent-quality\/$/m);

    const taskDir = path.join(env.repoDir, 'artifacts', 'agent-quality', 'task-001');
    assert.equal(fs.existsSync(path.join(taskDir, 'task-brief.md')), true);
    assert.equal(fs.existsSync(path.join(taskDir, 'logs')), true);
  } finally {
    env.cleanup();
  }

  // .gitignore が開始前からdirtyな場合は .git/info/exclude へフォールバックするテスト
  const env2 = setupTempRepo();
  try {
    fs.writeFileSync(path.join(env2.repoDir, '.gitignore'), 'node_modules/\n', 'utf8');
    const initRes2 = runHarness(env2.repoDir, ['init', '--task-id', 'task-002']);
    assert.equal(initRes2.data.gitignoreTarget, '.git/info/exclude');
    assert.equal(initRes2.data.gitignoreModified, true);
    const excludeContent = fs.readFileSync(path.join(env2.repoDir, '.git', 'info', 'exclude'), 'utf8');
    assert.match(excludeContent, /^review\.diff$/m);
    assert.equal(fs.readFileSync(path.join(env2.repoDir, '.gitignore'), 'utf8'), 'node_modules/\n');
  } finally {
    env2.cleanup();
  }
});

test('2 & 3. Gates preflight/A/B/C and freeze/verify-freeze detect mismatches', () => {
  const env = setupTempRepo();
  try {
    const taskId = 'gate-abc';
    runHarness(env.repoDir, ['init', '--task-id', taskId]);
    const taskDir = path.join(env.repoDir, 'artifacts', 'agent-quality', taskId);

    // 未記入テンプレートでは preflight 失敗
    const failPre = runHarness(env.repoDir, ['gate-check', '--gate', 'preflight'], false);
    assert.equal(failPre.data.ok, false);

    fillValidPreflight(taskDir, taskId);
    const okPre = runHarness(env.repoDir, ['gate-check', '--gate', 'preflight']);
    assert.equal(okPre.data.ok, true);

    // design.md 未編集で Gate A 失敗
    const failA = runHarness(env.repoDir, ['gate-check', '--gate', 'A'], false);
    assert.equal(failA.data.ok, false);

    fillValidGateA(taskDir, taskId);
    const okA = runHarness(env.repoDir, ['gate-check', '--gate', 'A']);
    assert.equal(okA.data.ok, true);

    // Source-code-blind: No では Gate B 失敗
    fillValidGateB(taskDir, taskId);
    const tmPath = path.join(taskDir, 'test-matrix.md');
    fs.writeFileSync(
      tmPath,
      fs.readFileSync(tmPath, 'utf8').replace('Source-code-blind: Yes', 'Source-code-blind: No'),
      'utf8'
    );
    const failB = runHarness(env.repoDir, ['gate-check', '--gate', 'B'], false);
    assert.equal(failB.data.ok, false);

    fillValidGateB(taskDir, taskId);
    const okB = runHarness(env.repoDir, ['gate-check', '--gate', 'B']);
    assert.equal(okB.data.ok, true);

    // 実装追加＋ユーザー既存変更も混ぜてテスト
    fs.writeFileSync(
      path.join(env.repoDir, 'src', 'index.js'),
      'export const add = (a, b) => a + b;\nexport const multiply = (a, b) => a * b;\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(env.repoDir, 'src', 'index.test.js'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { multiply } from './index.js';\ntest('multiply', () => assert.equal(multiply(2,3), 6));\n",
      'utf8'
    );

    const freezeRes = runHarness(env.repoDir, ['freeze']);
    assert.equal(freezeRes.data.ok, true);
    assert.equal(fs.existsSync(path.join(taskDir, 'review.diff')), true);
    const diffText = fs.readFileSync(path.join(taskDir, 'review.diff'), 'utf8');
    assert.match(diffText, /src\/index\.js/);
    assert.match(diffText, /src\/index\.test\.js/);

    const okC = runHarness(env.repoDir, ['gate-check', '--gate', 'C']);
    assert.equal(okC.data.ok, true);

    const okVerify = runHarness(env.repoDir, ['verify-freeze']);
    assert.equal(okVerify.data.ok, true);

    // 1バイト改変で verify-freeze 失敗
    fs.appendFileSync(path.join(env.repoDir, 'src', 'index.js'), '// tampered\n', 'utf8');
    const failVerify = runHarness(env.repoDir, ['verify-freeze'], false);
    assert.equal(failVerify.data.ok, false);
  } finally {
    env.cleanup();
  }
});

test('4 & 5. Gates D/E validate findings & verdicts and enforce 3-cycle remediation limit', () => {
  const env = setupTempRepo();
  try {
    const taskId = 'cycle-limit';
    runHarness(env.repoDir, ['init', '--task-id', taskId]);
    const taskDir = path.join(env.repoDir, 'artifacts', 'agent-quality', taskId);
    fillValidPreflight(taskDir, taskId);
    fillValidGateA(taskDir, taskId);
    fillValidGateB(taskDir, taskId);

    fs.writeFileSync(path.join(env.repoDir, 'src', 'feature.js'), 'export const x = 1;\n', 'utf8');
    const freeze1 = runHarness(env.repoDir, ['freeze']);

    // P1 OPEN があると Gate E 失敗
    fillValidGateDE(taskDir, taskId, freeze1.data.headSha, freeze1.data.treeHash, 1, {
      findingRows:
        '| FIND-001 | code-reviewer | P1 | src/feature.js:1 | repro | impact | root | fix | - | OPEN |',
    });
    const okD = runHarness(env.repoDir, ['gate-check', '--gate', 'D']);
    assert.equal(okD.data.ok, true);
    const failE = runHarness(env.repoDir, ['gate-check', '--gate', 'E'], false);
    assert.equal(failE.data.ok, false);

    // P2 OPEN で Accepted risks 未記載でも Gate E 失敗
    fillValidGateDE(taskDir, taskId, freeze1.data.headSha, freeze1.data.treeHash, 1, {
      findingRows:
        '| FIND-002 | code-reviewer | P2 | src/feature.js:1 | repro | impact | root | defer | - | OPEN |',
    });
    const failEP2 = runHarness(env.repoDir, ['gate-check', '--gate', 'E'], false);
    assert.equal(failEP2.data.ok, false);

    // Accepted risks に明記し P1 がなければ Gate E 合格
    fillValidGateDE(taskDir, taskId, freeze1.data.headSha, freeze1.data.treeHash, 1, {
      findingRows:
        '| FIND-002 | code-reviewer | P2 | src/feature.js:1 | repro | impact | root | defer | - | ACCEPTED |',
      acceptedRisks: '- FIND-002: 低頻度境界条件のため次リリース対応（承認: user）',
    });
    const passE = runHarness(env.repoDir, ['gate-check', '--gate', 'E']);
    assert.equal(passE.data.ok, true);

    // 修正サイクル 1, 2, 3 回目は成功、4回目で ESCALATED
    for (let i = 1; i <= 3; i++) {
      const unf = runHarness(env.repoDir, ['unfreeze', '--reason', 'remediation']);
      assert.equal(unf.data.cycleCount, i);
      assert.equal(unf.data.round, i + 1);
      runHarness(env.repoDir, ['freeze']);
    }

    const esc = runHarness(env.repoDir, ['unfreeze', '--reason', 'remediation'], false);
    assert.equal(esc.data.escalated, true);
    assert.equal(esc.data.state.status, 'ESCALATED');
  } finally {
    env.cleanup();
  }
});

test('6. Gate F release on main creates agent/<task-id>, deletes review.diff, excludes artifacts & user WIP, and pushes to remote', () => {
  const env = setupTempRepo({ baseBranch: 'main', withRemote: true });
  try {
    const taskId = 'deliver-main';
    // ユーザー既存変更を作成
    fs.writeFileSync(path.join(env.repoDir, 'user-wip.txt'), 'keep untouched\n', 'utf8');

    runHarness(env.repoDir, ['init', '--task-id', taskId]);
    const taskDir = path.join(env.repoDir, 'artifacts', 'agent-quality', taskId);
    fillValidPreflight(taskDir, taskId);
    fillValidGateA(taskDir, taskId);
    fillValidGateB(taskDir, taskId);

    fs.writeFileSync(
      path.join(env.repoDir, 'src', 'index.js'),
      'export const add = (a, b) => a + b;\nexport const multiply = (a, b) => a * b;\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(env.repoDir, 'src', 'index.test.js'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { multiply } from './index.js';\ntest('multiply', () => assert.equal(multiply(2,3), 6));\n",
      'utf8'
    );

    const mainHeadBefore = execGit(env.repoDir, ['rev-parse', 'main']).trim();
    const freezeRes = runHarness(env.repoDir, ['freeze']);
    assert.equal(fs.existsSync(path.join(taskDir, 'review.diff')), true);

    runHarness(env.repoDir, ['verify-run', '--check', 'unit', '--cmd', 'node --test src/index.test.js']);
    fillValidGateDE(taskDir, taskId, freezeRes.data.headSha, freezeRes.data.treeHash, 1);

    const dryRes = runHarness(env.repoDir, [
      'release',
      '--dry-run',
      '--commit-message',
      'feat: 乗算機能を追加',
    ]);
    assert.equal(dryRes.data.dryRun, true);
    assert.equal(dryRes.data.targetBranch, `agent/${taskId}`);
    assert.equal(dryRes.data.plannedCleanupTargets.length, 1);
    assert.equal(fs.existsSync(path.join(taskDir, 'review.diff')), true);

    const relRes = runHarness(env.repoDir, [
      'release',
      '--commit-message',
      'feat: 乗算機能を追加',
    ]);
    assert.equal(relRes.data.ok, true);
    assert.equal(relRes.data.branch, `agent/${taskId}`);
    assert.equal(relRes.data.status, 'COMPLETED');
    assert.equal(relRes.data.reviewDiffRemaining.length, 0);
    assert.equal(fs.existsSync(path.join(taskDir, 'review.diff')), false);

    // コミット内容検証: 本番コード・テスト・.gitignore のみ。user-wip.txt や artifacts や review.diff は含まれない
    const committedFiles = execGit(env.repoDir, [
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      relRes.data.commitSha,
    ])
      .trim()
      .split(/\r?\n/);
    assert.ok(committedFiles.includes('src/index.js'));
    assert.ok(committedFiles.includes('src/index.test.js'));
    assert.ok(committedFiles.includes('.gitignore'));
    assert.ok(!committedFiles.some((f) => f.includes('review.diff')));
    assert.ok(!committedFiles.some((f) => f.startsWith('artifacts/agent-quality')));
    assert.ok(!committedFiles.includes('user-wip.txt'));

    // 日本語コミットメッセージ保持確認
    const commitMsg = execGit(env.repoDir, ['log', '-1', '--pretty=%B', relRes.data.commitSha]).trim();
    assert.equal(commitMsg, 'feat: 乗算機能を追加');

    // リモート反映と保護ブランチ main 不変確認
    const remoteRef = execGit(env.repoDir, [
      'ls-remote',
      'origin',
      `refs/heads/agent/${taskId}`,
    ]).trim();
    assert.ok(remoteRef.startsWith(relRes.data.commitSha));
    const mainHeadAfter = execGit(env.repoDir, ['rev-parse', 'main']).trim();
    assert.equal(mainHeadAfter, mainHeadBefore);

    // ユーザーの既存変更はそのまま作業ツリーに維持
    assert.equal(
      fs.readFileSync(path.join(env.repoDir, 'user-wip.txt'), 'utf8'),
      'keep untouched\n'
    );

    const gateF = runHarness(env.repoDir, ['gate-check', '--gate', 'F']);
    assert.equal(gateF.data.ok, true);
  } finally {
    env.cleanup();
  }
});

test('7. Gate F release on existing feature branch keeps that branch and pushes directly', () => {
  const env = setupTempRepo({ baseBranch: 'main', withRemote: true });
  try {
    execGit(env.repoDir, ['checkout', '-b', 'feat/custom-work']);
    const taskId = 'deliver-feature';
    runHarness(env.repoDir, ['init', '--task-id', taskId]);
    const taskDir = path.join(env.repoDir, 'artifacts', 'agent-quality', taskId);
    fillValidPreflight(taskDir, taskId);
    fillValidGateA(taskDir, taskId);
    fillValidGateB(taskDir, taskId);

    fs.writeFileSync(path.join(env.repoDir, 'src', 'custom.js'), 'export const c = 42;\n', 'utf8');
    const freezeRes = runHarness(env.repoDir, ['freeze']);
    fillValidGateDE(taskDir, taskId, freezeRes.data.headSha, freezeRes.data.treeHash, 1);

    const relRes = runHarness(env.repoDir, ['release', '--commit-message', 'feat: カスタム作業']);
    assert.equal(relRes.data.ok, true);
    assert.equal(relRes.data.branch, 'feat/custom-work');
    const remoteRef = execGit(env.repoDir, [
      'ls-remote',
      'origin',
      'refs/heads/feat/custom-work',
    ]).trim();
    assert.ok(remoteRef.startsWith(relRes.data.commitSha));
  } finally {
    env.cleanup();
  }
});

test('8. Secret scanner and blocked stage pattern prevent leaking credentials during release', () => {
  const env = setupTempRepo({ baseBranch: 'main', withRemote: true });
  try {
    const taskId = 'secret-guard';
    runHarness(env.repoDir, ['init', '--task-id', taskId]);
    const taskDir = path.join(env.repoDir, 'artifacts', 'agent-quality', taskId);
    fillValidPreflight(taskDir, taskId);
    fillValidGateA(taskDir, taskId);
    fillValidGateB(taskDir, taskId);

    const fakeAws = 'AKIA' + 'IOSFODNN7EXAMPLE';
    fs.writeFileSync(
      path.join(env.repoDir, 'src', 'leaked.js'),
      `export const key = "${fakeAws}";\n`,
      'utf8'
    );
    const freezeRes = runHarness(env.repoDir, ['freeze']);
    fillValidGateDE(taskDir, taskId, freezeRes.data.headSha, freezeRes.data.treeHash, 1);

    const failRel = runHarness(env.repoDir, ['release', '--commit-message', 'test secret'], false);
    assert.equal(failRel.status, 1);
    assert.match(failRel.data.message || failRel.raw, /機密情報/);

    // ステージングが解除されていること
    const staged = execGit(env.repoDir, ['diff', '--cached', '--name-only']).trim();
    assert.equal(staged, '');
  } finally {
    env.cleanup();
  }
});

test('9. Missing remote blocks safely after local commit and recovers via resume + release --push-only', () => {
  const env = setupTempRepo({ baseBranch: 'main', withRemote: false });
  try {
    const taskId = 'push-recovery';
    runHarness(env.repoDir, ['init', '--task-id', taskId]);
    const taskDir = path.join(env.repoDir, 'artifacts', 'agent-quality', taskId);
    fillValidPreflight(taskDir, taskId);
    fillValidGateA(taskDir, taskId);
    fillValidGateB(taskDir, taskId);

    fs.writeFileSync(path.join(env.repoDir, 'src', 'rec.js'), 'export const r = 1;\n', 'utf8');
    const freezeRes = runHarness(env.repoDir, ['freeze']);
    fillValidGateDE(taskDir, taskId, freezeRes.data.headSha, freezeRes.data.treeHash, 1);

    const blockedRel = runHarness(env.repoDir, ['release', '--commit-message', 'feat: リカバリ検証'], false);
    assert.equal(blockedRel.data.blocked, true);
    assert.ok(blockedRel.data.commitSha);

    // リモートを追加して再開＆--push-only
    fs.mkdirSync(env.remoteDir, { recursive: true });
    execGit(env.remoteDir, ['init', '--bare']);
    execGit(env.repoDir, ['remote', 'add', 'origin', env.remoteDir]);

    const resumed = runHarness(env.repoDir, ['resume']);
    assert.equal(resumed.data.status, 'IN_PROGRESS');

    const pushed = runHarness(env.repoDir, ['release', '--push-only']);
    assert.equal(pushed.data.ok, true);
    assert.equal(pushed.data.commitSha, blockedRel.data.commitSha);
    assert.equal(pushed.data.status, 'COMPLETED');
  } finally {
    env.cleanup();
  }
});

test('10. Antigravity lifecycle hooks enforce freeze, block dangerous commands, redact audit logs, and control stop loop', () => {
  const env = setupTempRepo();
  try {
    const agentsDir = path.join(env.repoDir, '.agents');
    const commonCtx = { workspacePaths: [env.repoDir], cwd: env.repoDir };

    // Idle 時は SessionStart={} / Stop=allow
    const ssIdle = runHook(agentsDir, 'harness/hooks/session-start.mjs', commonCtx);
    assert.deepEqual(ssIdle, {});
    const stopIdle = runHook(agentsDir, 'harness/hooks/stop-gate.mjs', {
      ...commonCtx,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
    });
    assert.equal(stopIdle.decision, 'allow');

    // タスク開始 + 既存dirtyファイル
    fs.writeFileSync(path.join(env.repoDir, 'user-dirty.txt'), 'dirty\n', 'utf8');
    const taskId = 'hook-checks';
    runHarness(env.repoDir, ['init', '--task-id', taskId]);
    const taskDir = path.join(env.repoDir, 'artifacts', 'agent-quality', taskId);

    // Active 時は SessionStart が injectSteps を返す
    const ssActive = runHook(agentsDir, 'harness/hooks/session-start.mjs', commonCtx);
    assert.equal(Array.isArray(ssActive.injectSteps), true);
    assert.match(ssActive.injectSteps[0].systemMessage.systemMessage, /hook-checks/);

    // 既存dirtyへの編集は force_ask
    const dirtyEdit = runHook(agentsDir, 'harness/hooks/pre-tool-use.mjs', {
      ...commonCtx,
      toolCall: { name: 'edit_file', args: { Path: path.join(env.repoDir, 'user-dirty.txt') } },
    });
    assert.equal(dirtyEdit.decision, 'force_ask');

    // 破壊的Gitやコマンド連結バイパスは deny
    const hardReset = runHook(agentsDir, 'harness/hooks/pre-tool-use.mjs', {
      ...commonCtx,
      toolCall: { name: 'run_command', args: { CommandLine: 'git reset --hard HEAD' } },
    });
    assert.equal(hardReset.decision, 'deny');

    const chainBypass = runHook(agentsDir, 'harness/hooks/pre-tool-use.mjs', {
      ...commonCtx,
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'node .agents/harness/harness.mjs status && rm -rf /' },
      },
    });
    assert.equal(chainBypass.decision, 'deny');

    // 純粋なハーネス release 呼び出しは --commit-message に review.diff の文字があっても許可
    const pureHarness = runHook(agentsDir, 'harness/hooks/pre-tool-use.mjs', {
      ...commonCtx,
      toolCall: {
        name: 'run_command',
        args: {
          CommandLine: 'node .agents/harness/harness.mjs release --commit-message "chore: review.diff 削除後に確定"',
        },
      },
    });
    assert.equal(pureHarness.decision, 'allow');

    // タスク凍結後のガード確認
    fillValidPreflight(taskDir, taskId);
    fillValidGateA(taskDir, taskId);
    fillValidGateB(taskDir, taskId);
    fs.writeFileSync(path.join(env.repoDir, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
    runHarness(env.repoDir, ['freeze']);

    // 凍結中のソース編集は deny、品質記録編集は allow
    const frozenCodeWrite = runHook(agentsDir, 'harness/hooks/pre-tool-use.mjs', {
      ...commonCtx,
      toolCall: { name: 'write_file', args: { Path: path.join(env.repoDir, 'src', 'a.js') } },
    });
    assert.equal(frozenCodeWrite.decision, 'deny');

    const frozenDocWrite = runHook(agentsDir, 'harness/hooks/pre-tool-use.mjs', {
      ...commonCtx,
      toolCall: { name: 'write_file', args: { Path: path.join(taskDir, 'findings.md') } },
    });
    assert.equal(frozenDocWrite.decision, 'allow');

    // 直接 git commit / git add -A は deny
    const directCommit = runHook(agentsDir, 'harness/hooks/pre-tool-use.mjs', {
      ...commonCtx,
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "bypass"' } },
    });
    assert.equal(directCommit.decision, 'deny');

    // PostToolUse は秘密情報をマスクしてログ記録し {} を返す
    const fakePat = 'ghp_' + 'x'.repeat(36);
    const postRes = runHook(agentsDir, 'harness/hooks/post-tool-use.mjs', {
      ...commonCtx,
      stepIdx: 12,
      toolCall: { name: 'run_command', args: { CommandLine: `echo ${fakePat}` } },
    });
    assert.deepEqual(postRes, {});
    const auditText = fs.readFileSync(path.join(taskDir, 'logs', 'harness-audit.jsonl'), 'utf8');
    assert.ok(!auditText.includes(fakePat));
    assert.match(auditText, /\*\*\*REDACTED\*\*\*/);

    // Stop Gate: 未完了時 continue、continuationActive/fullyIdle:false/USER_CANCELED は allow
    const stopCont = runHook(agentsDir, 'harness/hooks/stop-gate.mjs', {
      ...commonCtx,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
    });
    assert.equal(stopCont.decision, 'continue');

    const stopLoopGuard = runHook(agentsDir, 'harness/hooks/stop-gate.mjs', {
      ...commonCtx,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: true,
    });
    assert.equal(stopLoopGuard.decision, 'allow');

    const stopBg = runHook(agentsDir, 'harness/hooks/stop-gate.mjs', {
      ...commonCtx,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: false,
      continuationActive: false,
    });
    assert.equal(stopBg.decision, 'allow');

    const stopCanceled = runHook(agentsDir, 'harness/hooks/stop-gate.mjs', {
      ...commonCtx,
      terminationReason: 'USER_CANCELED',
      fullyIdle: true,
      continuationActive: false,
    });
    assert.equal(stopCanceled.decision, 'allow');

    // block 後は allow
    runHarness(env.repoDir, ['block', '--reason', 'waiting user input']);
    const stopBlocked = runHook(agentsDir, 'harness/hooks/stop-gate.mjs', {
      ...commonCtx,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
    });
    assert.equal(stopBlocked.decision, 'allow');
  } finally {
    env.cleanup();
  }
});

test('11. Pack manifest, hooks.json, and AGENTS.md size limits are consistent', () => {
  const manifestPath = path.join(PACK_ROOT, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  for (const ag of manifest.agents) {
    assert.equal(fs.existsSync(path.join(PACK_AGENTS_DIR, 'agents', ag)), true, `Missing agent ${ag}`);
  }
  for (const sk of manifest.skills) {
    assert.equal(
      fs.existsSync(path.join(PACK_AGENTS_DIR, 'skills', sk, 'SKILL.md')),
      true,
      `Missing skill ${sk}`
    );
  }
  for (const rel of [...manifest.hooks, ...manifest.harness, ...manifest.templates]) {
    assert.equal(fs.existsSync(path.join(PACK_ROOT, rel)), true, `Missing pack file ${rel}`);
  }

  // 全ファイル数と manifest.total_files の一致確認
  let actualFileCount = 0;
  function countFiles(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'artifacts') {
        continue;
      }
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        countFiles(p);
      } else if (ent.isFile()) {
        actualFileCount += 1;
      }
    }
  }
  countFiles(PACK_ROOT);
  assert.equal(actualFileCount, manifest.total_files);

  // AGENTS.md 24,000 バイト上限未満であること
  const agentsMdSize = fs.statSync(path.join(PACK_AGENTS_DIR, 'AGENTS.md')).size;
  assert.ok(agentsMdSize < 24000, `AGENTS.md too large: ${agentsMdSize} bytes`);

  // hooks.json 構文＆参照パス確認＆両CWD実行検証
  const hooksJson = JSON.parse(fs.readFileSync(path.join(PACK_AGENTS_DIR, 'hooks.json'), 'utf8'));
  const qh = hooksJson['quality-harness'];
  assert.equal(qh.enabled, true);
  const allHookCommands = [];
  for (const ev of ['SessionStart', 'Stop']) {
    for (const h of qh[ev]) {
      allHookCommands.push({ ev, command: h.command });
    }
  }
  for (const ev of ['PreToolUse', 'PostToolUse']) {
    for (const group of qh[ev]) {
      for (const h of group.hooks) {
        allHookCommands.push({ ev, command: h.command });
      }
    }
  }
  for (const { ev, command } of allHookCommands) {
    const m = command.match(/harness\/hooks\/[a-z-]+\.mjs/);
    assert.ok(m, `Invalid hook command in ${ev}: ${command}`);
    assert.equal(fs.existsSync(path.join(PACK_AGENTS_DIR, m[0])), true, `Missing hook ${m[0]}`);
  }
  assert.equal(fs.existsSync(HARNESS_CLI), true);
});

test('12. Gate A/E regression: rejects P0/P1 below HTML comment, non-FIND IDs, P0 Critical, escaped pipes, failed checks, non-PASS AC, and partial ID matches', () => {
  const env = setupTempRepo();
  try {
    const taskId = 'gate-reg';
    runHarness(env.repoDir, ['init', '--task-id', taskId]);
    const taskDir = path.join(env.repoDir, 'artifacts', 'agent-quality', taskId);

    // AC-1 と AC-10 の境界一致テスト + Design challenge HTMLコメントのみ拒否
    fs.writeFileSync(
      path.join(taskDir, 'task-brief.md'),
      `# Task Brief
- Task ID: ${taskId}
- Risk level: Low

## Functional requirements
| Requirement ID | Requirement |
|---|---|
| REQ-001 | Provide feature |

## Acceptance criteria
| Acceptance ID | Given |
|---|---|
| AC-1 | first condition |
| AC-10 | tenth condition |
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(taskDir, 'design.md'),
      `# Design
- Task ID: ${taskId}
- Status: Approved

## Proposed architecture
Minimal module.

## Design challenge findings
<!-- TODO -->

## Acceptance criteria mapping
AC-10 only
`,
      'utf8'
    );
    const failA = runHarness(env.repoDir, ['gate-check', '--gate', 'A'], false);
    assert.equal(failA.data.ok, false);
    assert.ok(failA.data.errors.some((e) => e.includes('Design challenge findings')));
    assert.ok(failA.data.errors.some((e) => e.includes('AC-1')));

    // 正常な Gate A / B 記入
    fs.writeFileSync(
      path.join(taskDir, 'design.md'),
      `# Design
- Task ID: ${taskId}
- Status: Approved

## Proposed architecture
Minimal module.

## Design challenge findings
| ID | Severity | Challenge | Resolution | Status |
|---|---|---|---|---|
| CHG-1 | P3 | Edge case | Handled | CLOSED |

## Acceptance criteria mapping
AC-1, AC-10
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(taskDir, 'task-plan.md'),
      `# Plan
- Task ID: ${taskId}
| Task | Scope / files | Done when |
|---|---|---|
| TASK-001 | src/index.js | done |
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(taskDir, 'test-matrix.md'),
      `# Matrix
- Task ID: ${taskId}
- Designed before implementation: Yes
- Source-code-blind: Yes
| Test ID | Requirement / AC | Input / Steps | Expected result |
|---|---|---|---|
| TST-001 | AC-1, AC-10 | run | pass |
`,
      'utf8'
    );
    fs.writeFileSync(path.join(env.repoDir, 'src', 'index.js'), 'export const add = (a, b) => a + b;\nexport const sub = (a, b) => a - b;\n', 'utf8');
    const fr = runHarness(env.repoDir, ['freeze']);
    const { headSha, treeHash } = fr.data;

    const writeValidVerifAndAcc = () => {
      fs.writeFileSync(
        path.join(taskDir, 'verification.md'),
        `# Verification
- Task ID: ${taskId}
- Target revision: ${headSha}
- Frozen tree hash: ${treeHash}
- Auditor verdict: PASS

| Check | Command | Exit code | Pass | Fail | Skip | Log path | Result / notes |
|---|---|---:|---:|---:|---:|---|---|
| Unit tests | node --test | 0 | 2 | 0 | 0 | logs/u.log | PASS |

## Acceptance criteria traceability
| AC ID | Test ID / manual check | Result | Evidence |
|---|---|---|---|
| AC-1 | TST-001 | PASS | u.log |
| AC-10 | TST-001 | PASS | u.log |
`,
        'utf8'
      );
      fs.writeFileSync(
        path.join(taskDir, 'acceptance.md'),
        `# Acc
- Task ID: ${taskId}
- Final revision: ${headSha}
- Frozen tree hash: ${treeHash}
- Final verdict: PASS
`,
        'utf8'
      );
    };

    writeValidVerifAndAcc();

    // Case 1: テーブル直下の HTML コメントの下にある P0 OPEN を検出して Gate E 不合格
    fs.writeFileSync(
      path.join(taskDir, 'findings.md'),
      `# Findings
- Task ID: ${taskId}
- Review round: 1
- Target revision: ${headSha}
- Frozen tree hash: ${treeHash}
- code-reviewer verdict: PASS
- security-reviewer verdict: PASS

| Issue ID | Source agent | Severity | Location | Reproduction / evidence | Impact | Root cause | Fix / disposition | Retest | Status |
|---|---|---|---|---|---|---|---|---|---|
<!-- 例: | FIND-000 | code-reviewer | P1 | x | x | x | x | x | x | CLOSED | -->
| FIND-001 | security-reviewer | P0 | src/index.js:1 | repro | High | bug | - | - | OPEN |
`,
      'utf8'
    );
    const failComment = runHarness(env.repoDir, ['gate-check', '--gate', 'E'], false);
    assert.equal(failComment.data.ok, false);

    // Case 2: 非FINDプレフィックス (SEC-001) + "P0 Critical" 表記 + セル内エスケープパイプ (\|)
    fs.writeFileSync(
      path.join(taskDir, 'findings.md'),
      `# Findings
- Task ID: ${taskId}
- Review round: 1
- Target revision: ${headSha}
- Frozen tree hash: ${treeHash}
- code-reviewer verdict: PASS
- security-reviewer verdict: PASS

| Issue ID | Source agent | Severity | Location | Reproduction / evidence | Impact | Root cause | Fix / disposition | Retest | Status |
|---|---|---|---|---|---|---|---|---|---|
| SEC-001 | security-reviewer | P0 Critical | src/index.js:1 | \`a | b\` or foo \\| bar | High | bug | - | - | OPEN |
`,
      'utf8'
    );
    const failSec = runHarness(env.repoDir, ['gate-check', '--gate', 'E'], false);
    assert.equal(failSec.data.ok, false);
    assert.ok(failSec.data.errors.some((e) => e.includes('SEC-001')));

    // Case 3: P2 FIND-1 に対し Accepted risks が FIND-10 のみなら不合格
    fs.writeFileSync(
      path.join(taskDir, 'findings.md'),
      `# Findings
- Task ID: ${taskId}
- Review round: 1
- Target revision: ${headSha}
- Frozen tree hash: ${treeHash}
- code-reviewer verdict: PASS
- security-reviewer verdict: PASS

| Issue ID | Source agent | Severity | Location | Reproduction / evidence | Impact | Root cause | Fix / disposition | Retest | Status |
|---|---|---|---|---|---|---|---|---|---|
| FIND-1 | code-reviewer | P2 | src/index.js:1 | minor | low | style | defer | - | ACCEPTED |

## Accepted risks
- FIND-10: unrelated risk
`,
      'utf8'
    );
    const failPartialId = runHarness(env.repoDir, ['gate-check', '--gate', 'E'], false);
    assert.equal(failPartialId.data.ok, false);

    // Case 4: verification.md の Exit code: 1 / Fail: 3 および AC Result: PENDING を拒否
    fs.writeFileSync(
      path.join(taskDir, 'findings.md'),
      `# Findings
- Task ID: ${taskId}
- Review round: 1
- Target revision: ${headSha}
- Frozen tree hash: ${treeHash}
- code-reviewer verdict: PASS
- security-reviewer verdict: PASS
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(taskDir, 'verification.md'),
      `# Verification
- Task ID: ${taskId}
- Target revision: ${headSha}
- Frozen tree hash: ${treeHash}
- Auditor verdict: PASS

| Check | Command | Exit code | Pass | Fail | Skip | Log path | Result / notes |
|---|---|---:|---:|---:|---:|---|---|
| Unit tests | node --test | 1 | 0 | 3 | 0 | logs/u.log | FAIL |

## Acceptance criteria traceability
| AC ID | Test ID / manual check | Result | Evidence |
|---|---|---|---|
| AC-1 | TST-001 | PENDING | - |
| AC-10 | TST-001 | SKIPPED | - |
`,
      'utf8'
    );
    const failVerif = runHarness(env.repoDir, ['gate-check', '--gate', 'E'], false);
    assert.equal(failVerif.data.ok, false);
    assert.ok(failVerif.data.errors.some((e) => e.includes('非ゼロ終了コード')));
    assert.ok(failVerif.data.errors.some((e) => e.includes('失敗テスト')));
    assert.ok(failVerif.data.errors.some((e) => e.includes('AC-1')));
  } finally {
    env.cleanup();
  }
});

test('13. PreToolUse & verify-run security regression: blocks redirect/comment/verify-run bypasses, allows safe grep/2>&1, and hooks.json works from both CWDs', () => {
  const env = setupTempRepo();
  try {
    const agentsDir = path.join(env.repoDir, '.agents');
    const ctx = { workspacePaths: [env.repoDir], cwd: env.repoDir };

    // hooks.json の実コマンドが repoRoot CWD と .agents CWD の両方で起動できること
    const hooksJson = JSON.parse(fs.readFileSync(path.join(agentsDir, 'hooks.json'), 'utf8'));
    const preCmd = hooksJson['quality-harness'].PreToolUse[0].hooks[0].command;
    for (const runCwd of [env.repoDir, agentsDir]) {
      const out = execFileSync(preCmd, {
        cwd: runCwd,
        shell: true,
        encoding: 'utf8',
        input: JSON.stringify({
          ...ctx,
          toolCall: { name: 'run_command', args: { CommandLine: 'git status' } },
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      assert.equal(JSON.parse(out.trim()).decision, 'allow');
    }

    // タスク外: main 上でブランチ名省略の git push は force_ask
    const barePush = runHook(agentsDir, 'harness/hooks/pre-tool-use.mjs', {
      ...ctx,
      toolCall: { name: 'run_command', args: { CommandLine: 'git push' } },
    });
    assert.equal(barePush.decision, 'force_ask');

    // タスク初期化＆凍結
    const taskId = 'sec-guard';
    runHarness(env.repoDir, ['init', '--task-id', taskId]);
    const taskDir = path.join(env.repoDir, 'artifacts', 'agent-quality', taskId);
    fillValidPreflight(taskDir, taskId);
    fillValidGateA(taskDir, taskId);
    fillValidGateB(taskDir, taskId);
    fs.writeFileSync(path.join(env.repoDir, 'src', 'index.js'), 'export const add = (a, b) => a + b + 0;\n', 'utf8');
    runHarness(env.repoDir, ['freeze']);

    // 凍結中のリダイレクト改ざん -> deny
    const redir = runHook(agentsDir, 'harness/hooks/pre-tool-use.mjs', {
      ...ctx,
      toolCall: { name: 'run_command', args: { CommandLine: 'echo hacked > src/index.js' } },
    });
    assert.equal(redir.decision, 'deny');

    // 凍結中のコメント偽装 -> deny
    const commentBypass = runHook(agentsDir, 'harness/hooks/pre-tool-use.mjs', {
      ...ctx,
      toolCall: { name: 'run_command', args: { CommandLine: `rm -rf src/ # artifacts/agent-quality/${taskId}/` } },
    });
    assert.equal(commentBypass.decision, 'deny');

    // 凍結中の verify-run 経由 sed -i -> PreToolUse も verify-run 本体も拒否
    const vrHook = runHook(agentsDir, 'harness/hooks/pre-tool-use.mjs', {
      ...ctx,
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'node .agents/harness/harness.mjs verify-run --check x --cmd "sed -i s/0/9/ src/index.js"' },
      },
    });
    assert.equal(vrHook.decision, 'deny');
    const vrDirect = runHarness(env.repoDir, ['verify-run', '--check', 'x', '--cmd', 'sed -i s/0/9/ src/index.js'], false);
    assert.equal(vrDirect.status, 1);

    // 無害な grep "git reset --hard" や 2>&1 / >/dev/null は誤ブロックしない
    const safeGrep = runHook(agentsDir, 'harness/hooks/pre-tool-use.mjs', {
      ...ctx,
      toolCall: { name: 'run_command', args: { CommandLine: 'grep "git reset --hard" src/index.js' } },
    });
    assert.equal(safeGrep.decision, 'allow');

    const safeRedirect = runHook(agentsDir, 'harness/hooks/pre-tool-use.mjs', {
      ...ctx,
      toolCall: { name: 'run_command', args: { CommandLine: 'node --version 2>&1 >/dev/null' } },
    });
    assert.equal(safeRedirect.decision, 'allow');
  } finally {
    env.cleanup();
  }
});

test('14. Release failure preserves review.diff & original branch, and secret scanner catches Basic-auth URL & Bearer JWT', () => {
  const env = setupTempRepo({ baseBranch: 'main', withRemote: true });
  try {
    const taskId = 'release-safe';
    runHarness(env.repoDir, ['init', '--task-id', taskId]);
    const taskDir = path.join(env.repoDir, 'artifacts', 'agent-quality', taskId);
    fillValidPreflight(taskDir, taskId);
    fillValidGateA(taskDir, taskId);
    fillValidGateB(taskDir, taskId);

    fs.writeFileSync(
      path.join(env.repoDir, 'src', 'index.js'),
      'export const url = "https://admin:SuperSecretPass123@db.internal/app";\nexport const tok = "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig12345";\n',
      'utf8'
    );
    const fr = runHarness(env.repoDir, ['freeze']);
    fillValidGateDE(taskDir, taskId, fr.data.headSha, fr.data.treeHash, 1);

    const relFail = runHarness(env.repoDir, ['release', '--commit-message', 'feat: secret'], false);
    assert.equal(relFail.status, 1);
    assert.match(relFail.data.message || relFail.raw, /機密情報/);

    // 失敗時に review.diff が消されず、ブランチも main のまま保持されていること
    assert.equal(fs.existsSync(path.join(taskDir, 'review.diff')), true);
    assert.equal(execGit(env.repoDir, ['branch', '--show-current']).trim(), 'main');
    const gateEAfter = runHarness(env.repoDir, ['gate-check', '--gate', 'E']);
    assert.equal(gateEAfter.data.ok, true);
  } finally {
    env.cleanup();
  }
});

test('15. Gate F preserves pre-staged user files via temp index, push-only succeeds after rebase, and git worktree exclude works', () => {
  // (a) 事前 git add 済みユーザーファイルの隔離と保持
  const env1 = setupTempRepo({ baseBranch: 'main', withRemote: true });
  try {
    fs.writeFileSync(path.join(env1.repoDir, 'user-staged.txt'), 'staged before init\n', 'utf8');
    execGit(env1.repoDir, ['add', 'user-staged.txt']);

    const taskId = 'pre-staged';
    runHarness(env1.repoDir, ['init', '--task-id', taskId]);
    const taskDir = path.join(env1.repoDir, 'artifacts', 'agent-quality', taskId);
    fillValidPreflight(taskDir, taskId);
    fillValidGateA(taskDir, taskId);
    fillValidGateB(taskDir, taskId);

    fs.writeFileSync(path.join(env1.repoDir, 'src', 'index.js'), 'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n', 'utf8');
    const fr = runHarness(env1.repoDir, ['freeze']);
    fillValidGateDE(taskDir, taskId, fr.data.headSha, fr.data.treeHash, 1);

    const rel = runHarness(env1.repoDir, ['release', '--commit-message', 'feat: pre-staged safe']);
    assert.equal(rel.data.ok, true);

    const committed = execGit(env1.repoDir, ['diff-tree', '--no-commit-id', '--name-only', '-r', rel.data.commitSha])
      .trim()
      .split(/\r?\n/);
    assert.ok(committed.includes('src/index.js'));
    assert.ok(!committed.includes('user-staged.txt'));

    // コミット後も user-staged.txt が本物のindexにステージされたまま残っていること
    const statusAfter = execGit(env1.repoDir, ['status', '--porcelain']);
    assert.match(statusAfter, /^A\s+user-staged\.txt$/m);
    assert.ok(!statusAfter.includes('src/index.js'));
  } finally {
    env1.cleanup();
  }

  // (b) リモート競合 -> BLOCKED -> pull --rebase -> resume -> release --push-only 成功
  const env2 = setupTempRepo({ baseBranch: 'main', withRemote: true });
  try {
    execGit(env2.repoDir, ['checkout', '-b', 'feat/rebase-rec']);
    execGit(env2.repoDir, ['push', '-u', 'origin', 'feat/rebase-rec']);

    const cloneDir = path.join(env2.baseDir, 'other-clone');
    execGit(env2.baseDir, ['clone', env2.remoteDir, cloneDir]);
    execGit(cloneDir, ['config', 'user.name', 'Other']);
    execGit(cloneDir, ['config', 'user.email', 'other@example.com']);
    execGit(cloneDir, ['checkout', 'feat/rebase-rec']);
    fs.writeFileSync(path.join(cloneDir, 'remote-change.txt'), 'remote\n', 'utf8');
    execGit(cloneDir, ['add', 'remote-change.txt']);
    execGit(cloneDir, ['commit', '-m', 'chore: remote ahead']);
    execGit(cloneDir, ['push', 'origin', 'feat/rebase-rec']);

    const taskId = 'rebase-rec';
    runHarness(env2.repoDir, ['init', '--task-id', taskId]);
    const taskDir = path.join(env2.repoDir, 'artifacts', 'agent-quality', taskId);
    fillValidPreflight(taskDir, taskId);
    fillValidGateA(taskDir, taskId);
    fillValidGateB(taskDir, taskId);
    fs.writeFileSync(path.join(env2.repoDir, 'src', 'index.js'), 'export const add = (a, b) => a + b;\nexport const div = (a, b) => a / b;\n', 'utf8');
    const fr = runHarness(env2.repoDir, ['freeze']);
    fillValidGateDE(taskDir, taskId, fr.data.headSha, fr.data.treeHash, 1);

    const blocked = runHarness(env2.repoDir, ['release', '--commit-message', 'feat: local'], false);
    assert.equal(blocked.data.blocked, true);

    execGit(env2.repoDir, ['pull', '--rebase', 'origin', 'feat/rebase-rec']);
    runHarness(env2.repoDir, ['resume']);
    const pushed = runHarness(env2.repoDir, ['release', '--push-only']);
    assert.equal(pushed.data.ok, true);
    assert.equal(pushed.data.status, 'COMPLETED');
    assert.notEqual(pushed.data.commitSha, blocked.data.commitSha);
  } finally {
    env2.cleanup();
  }

  // (c) git worktree + dirty .gitignore でもクラッシュしないこと
  const env3 = setupTempRepo({ baseBranch: 'main', withRemote: false });
  try {
    const wtDir = path.join(env3.baseDir, 'worktree-branch');
    execGit(env3.repoDir, ['worktree', 'add', '-b', 'wt-test', wtDir]);
    fs.writeFileSync(path.join(wtDir, '.gitignore'), 'node_modules/\n', 'utf8');
    const initWt = runHarness(wtDir, ['init', '--task-id', 'wt-task']);
    assert.equal(initWt.data.ok, true);
    assert.equal(initWt.data.gitignoreTarget, '.git/info/exclude');
  } finally {
    env3.cleanup();
  }
});

test('16. CLI parseArgs, prepare-branch created flag, state transition guards, and verify-run log versioning', () => {
  const env = setupTempRepo({ baseBranch: 'main', withRemote: true });
  try {
    // --json をサブコマンド前に置いても正常動作
    const stBefore = runHarness(env.repoDir, ['--json', 'status']);
    assert.equal(stBefore.data.ok, true);
    assert.equal(stBefore.data.status, 'IDLE');

    const taskId = 'cli-reg';
    runHarness(env.repoDir, ['init', '--task-id', taskId]);
    const taskDir = path.join(env.repoDir, 'artifacts', 'agent-quality', taskId);

    // 未凍結状態での unfreeze は拒否
    const failUnf = runHarness(env.repoDir, ['unfreeze', '--reason', 'remediation'], false);
    assert.equal(failUnf.status, 1);

    // prepare-branch 新規ブランチ作成時は created: true
    const prep = runHarness(env.repoDir, ['prepare-branch', '--branch', 'feat/new-created']);
    assert.equal(prep.data.created, true);
    assert.equal(prep.data.branch, 'feat/new-created');

    // verify-run の --cmd が -- 始まりでも true に化けずそのまま渡される + 同チェック連番ログ
    const vr1 = runHarness(env.repoDir, ['verify-run', '--check', 'unit', '--cmd', 'node --version']);
    const vr2 = runHarness(env.repoDir, ['verify-run', '--check', 'unit', '--cmd', 'node --version']);
    assert.equal(vr1.data.ok, true);
    assert.equal(vr2.data.ok, true);
    assert.notEqual(vr1.data.logPath, vr2.data.logPath);

    const vrDash = runHarness(env.repoDir, ['verify-run', '--check', 'dash', '--cmd', '--not-a-cmd'], false);
    assert.equal(vrDash.data.command, '--not-a-cmd');

    // 完了 (COMPLETED) 後の resume は拒否
    fillValidPreflight(taskDir, taskId);
    fillValidGateA(taskDir, taskId);
    fillValidGateB(taskDir, taskId);
    fs.writeFileSync(path.join(env.repoDir, 'src', 'index.js'), 'export const add = (a, b) => a + b + 1;\n', 'utf8');
    const fr = runHarness(env.repoDir, ['freeze']);
    fillValidGateDE(taskDir, taskId, fr.data.headSha, fr.data.treeHash, 1);
    const rel = runHarness(env.repoDir, ['release', '--commit-message', 'feat: done']);
    assert.equal(rel.data.status, 'COMPLETED');

    const failResume = runHarness(env.repoDir, ['resume'], false);
    assert.equal(failResume.status, 1);
  } finally {
    env.cleanup();
  }
});

test('17. Circuit breaker regression: stop-gate repeated/total limits, ESCALATED --force guards, gate-check streak escalation, and findings.md duplicate ID override', () => {
  // (a) stop-gate: 同一理由の連続2回（計3回目）で自動 ESCALATED & allow、--force なしの resume/init を拒否し resume --force でリセット再開
  const env1 = setupTempRepo();
  try {
    const agentsDir = path.join(env1.repoDir, '.agents');
    const commonCtx = {
      workspacePaths: [env1.repoDir],
      cwd: env1.repoDir,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
    };
    const taskId = 'cb-repeated';
    runHarness(env1.repoDir, ['init', '--task-id', taskId]);

    const r1 = runHook(agentsDir, 'harness/hooks/stop-gate.mjs', commonCtx);
    assert.equal(r1.decision, 'continue');
    assert.match(r1.reason, /同一理由 1\/2/);

    const r2 = runHook(agentsDir, 'harness/hooks/stop-gate.mjs', commonCtx);
    assert.equal(r2.decision, 'continue');
    assert.match(r2.reason, /同一理由 2\/2/);

    const r3 = runHook(agentsDir, 'harness/hooks/stop-gate.mjs', commonCtx);
    assert.equal(r3.decision, 'allow');

    const statePath1 = path.join(env1.repoDir, 'artifacts', 'agent-quality', taskId, 'harness-state.json');
    const stAfter = JSON.parse(fs.readFileSync(statePath1, 'utf8'));
    assert.equal(stAfter.status, 'ESCALATED');
    assert.match(stAfter.escalatedReason, /同一の未完了理由/);

    // ESCALATED 中の --force なし resume / init は拒否される
    const failResume = runHarness(env1.repoDir, ['resume'], false);
    assert.equal(failResume.status, 1);
    const failInit = runHarness(env1.repoDir, ['init', '--task-id', taskId], false);
    assert.equal(failInit.status, 1);

    // resume --force で再開でき、カウンタがリセットされる
    const forcedResume = runHarness(env1.repoDir, ['resume', '--force']);
    assert.equal(forcedResume.data.status, 'IN_PROGRESS');
    const stResumed = JSON.parse(fs.readFileSync(statePath1, 'utf8'));
    assert.equal(stResumed.stopGateContinuations, 0);
    assert.equal(stResumed.repeatedStopGateCount, 0);
  } finally {
    env1.cleanup();
  }

  // (b) stop-gate: 累計上限 (maxStopContinuations=5) 超過（計6回目）で自動 ESCALATED & allow
  const env2 = setupTempRepo();
  try {
    const agentsDir = path.join(env2.repoDir, '.agents');
    const commonCtx = {
      workspacePaths: [env2.repoDir],
      cwd: env2.repoDir,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
    };
    const taskId = 'cb-total';
    runHarness(env2.repoDir, ['init', '--task-id', taskId]);
    const taskDir = path.join(env2.repoDir, 'artifacts', 'agent-quality', taskId);

    // 1回目・2回目: task-brief 未記入（同一理由 1/2, 2/2）
    assert.equal(runHook(agentsDir, 'harness/hooks/stop-gate.mjs', commonCtx).decision, 'continue');
    assert.equal(runHook(agentsDir, 'harness/hooks/stop-gate.mjs', commonCtx).decision, 'continue');

    // 3回目・4回目: preflight 通過後に design.md 未記入（別の理由で 1/2, 2/2）
    fillValidPreflight(taskDir, taskId);
    assert.equal(runHook(agentsDir, 'harness/hooks/stop-gate.mjs', commonCtx).decision, 'continue');
    assert.equal(runHook(agentsDir, 'harness/hooks/stop-gate.mjs', commonCtx).decision, 'continue');

    // 5回目: Gate A 通過後に Gate B 未記入（別の理由で 1/2、累計 5/5）
    fillValidGateA(taskDir, taskId);
    const r5 = runHook(agentsDir, 'harness/hooks/stop-gate.mjs', commonCtx);
    assert.equal(r5.decision, 'continue');
    assert.match(r5.reason, /Stop継続 5\/5/);

    // 6回目: 累計上限超過により自動 ESCALATED & allow
    const r6 = runHook(agentsDir, 'harness/hooks/stop-gate.mjs', commonCtx);
    assert.equal(r6.decision, 'allow');

    const stAfter = JSON.parse(fs.readFileSync(path.join(taskDir, 'harness-state.json'), 'utf8'));
    assert.equal(stAfter.status, 'ESCALATED');
    assert.match(stAfter.escalatedReason, /強制継続回数上限/);
  } finally {
    env2.cleanup();
  }

  // (c) gate-check: 連続5回失敗で自動 ESCALATED (exit 2)
  const env3 = setupTempRepo();
  try {
    const taskId = 'cb-gate-streak';
    runHarness(env3.repoDir, ['init', '--task-id', taskId]);

    for (let i = 1; i <= 4; i++) {
      const res = runHarness(env3.repoDir, ['gate-check', '--gate', 'preflight'], false);
      assert.equal(res.status, 1);
      assert.equal(res.data.consecutiveFailures, i);
    }

    const escRes = runHarness(env3.repoDir, ['gate-check', '--gate', 'preflight'], false);
    assert.equal(escRes.status, 2);
    assert.equal(escRes.data.escalated, true);
    assert.equal(escRes.data.state.status, 'ESCALATED');
  } finally {
    env3.cleanup();
  }

  // (d) findings.md: 重複 ID は後続行（最新ラウンド）で上書き評価される
  const env4 = setupTempRepo();
  try {
    const taskId = 'dup-finding-id';
    runHarness(env4.repoDir, ['init', '--task-id', taskId]);
    const taskDir = path.join(env4.repoDir, 'artifacts', 'agent-quality', taskId);
    fillValidPreflight(taskDir, taskId);
    fillValidGateA(taskDir, taskId);
    fillValidGateB(taskDir, taskId);
    fs.writeFileSync(path.join(env4.repoDir, 'src', 'index.js'), 'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n', 'utf8');
    const fr = runHarness(env4.repoDir, ['freeze']);

    // 1行目 OPEN -> 2行目 FIXED なら最新行が優先され Gate E 通過
    fillValidGateDE(taskDir, taskId, fr.data.headSha, fr.data.treeHash, 1, {
      findingRows: [
        '| FIND-001 | code-reviewer | P1 | src/index.js:1 | repro | high | bug | pending | - | OPEN |',
        '| FIND-001 | code-reviewer | P1 | src/index.js:1 | repro | high | bug | fixed | pass | FIXED |',
      ].join('\n'),
    });
    const passOverride = runHarness(env4.repoDir, ['gate-check', '--gate', 'E']);
    assert.equal(passOverride.data.ok, true);

    // 逆に 1行目 FIXED -> 2行目 OPEN なら最新行が優先され Gate E 不合格
    fillValidGateDE(taskDir, taskId, fr.data.headSha, fr.data.treeHash, 1, {
      findingRows: [
        '| FIND-001 | code-reviewer | P1 | src/index.js:1 | repro | high | bug | fixed | pass | FIXED |',
        '| FIND-001 | code-reviewer | P1 | src/index.js:1 | repro | high | bug | regression | fail | OPEN |',
      ].join('\n'),
    });
    const failOverride = runHarness(env4.repoDir, ['gate-check', '--gate', 'E'], false);
    assert.equal(failOverride.data.ok, false);
    assert.ok(failOverride.data.errors.some((e) => e.includes('FIND-001')));
  } finally {
    env4.cleanup();
  }
});

test('18. resume --extra-cycles requires --force, validates positive integer, preserves cycleCount, logs audit entry, and extends remediation limit', () => {
  const env = setupTempRepo();
  try {
    const taskId = 'extra-cycles-test';
    runHarness(env.repoDir, ['init', '--task-id', taskId]);
    const taskDir = path.join(env.repoDir, 'artifacts', 'agent-quality', taskId);
    fillValidPreflight(taskDir, taskId);
    fillValidGateA(taskDir, taskId);
    fillValidGateB(taskDir, taskId);
    fs.writeFileSync(path.join(env.repoDir, 'src', 'feature.js'), 'export const v = 1;\n', 'utf8');
    runHarness(env.repoDir, ['freeze']);

    // --force なしの --extra-cycles は BLOCKED / IN_PROGRESS でも拒否される
    runHarness(env.repoDir, ['block', '--reason', 'manual check']);
    const failNoForceBlocked = runHarness(env.repoDir, ['resume', '--extra-cycles', '2'], false);
    assert.equal(failNoForceBlocked.status, 1);
    assert.match(failNoForceBlocked.data.message || failNoForceBlocked.raw, /--force/);
    runHarness(env.repoDir, ['resume']);

    // 修正サイクルを 3/3 まで使い切り、4回目で ESCALATED
    for (let i = 1; i <= 3; i++) {
      const unf = runHarness(env.repoDir, ['unfreeze', '--reason', 'remediation']);
      assert.equal(unf.data.cycleCount, i);
      assert.equal(unf.data.maxRemediationCycles, 3);
      runHarness(env.repoDir, ['freeze']);
    }
    const esc1 = runHarness(env.repoDir, ['unfreeze', '--reason', 'remediation'], false);
    assert.equal(esc1.status, 2);
    assert.equal(esc1.data.escalated, true);
    assert.equal(esc1.data.state.status, 'ESCALATED');

    // --force なしの resume / resume --extra-cycles 2 は拒否
    assert.equal(runHarness(env.repoDir, ['resume'], false).status, 1);
    assert.equal(runHarness(env.repoDir, ['resume', '--extra-cycles', '2'], false).status, 1);

    // 不正な --extra-cycles は拒否
    for (const badVal of ['0', '-1', '1.5', 'abc', '']) {
      const badRes = runHarness(env.repoDir, ['resume', '--force', '--extra-cycles', badVal], false);
      assert.equal(badRes.status, 1, `Expected failure for --extra-cycles "${badVal}"`);
    }
    const missingVal = runHarness(env.repoDir, ['resume', '--force', '--extra-cycles'], false);
    assert.equal(missingVal.status, 1);

    // --extra-cycles なしの resume --force では cycleCount / maxRemediationCycles が変わらない
    const plainForce = runHarness(env.repoDir, ['resume', '--force']);
    assert.equal(plainForce.data.status, 'IN_PROGRESS');
    assert.equal(plainForce.data.cycleCount, 3);
    assert.equal(plainForce.data.maxRemediationCycles, 3);
    assert.equal(plainForce.data.extraCycles, 0);

    // 再度 unfreeze すると即座に ESCALATED に戻る
    const esc2 = runHarness(env.repoDir, ['unfreeze', '--reason', 'remediation'], false);
    assert.equal(esc2.status, 2);
    assert.equal(esc2.data.escalated, true);

    // resume --force --extra-cycles 2 で cycleCount=3 のまま上限が 5 に拡張される
    const extended = runHarness(env.repoDir, ['resume', '--force', '--extra-cycles', '2']);
    assert.equal(extended.data.ok, true);
    assert.equal(extended.data.status, 'IN_PROGRESS');
    assert.equal(extended.data.cycleCount, 3);
    assert.equal(extended.data.extraCycles, 2);
    assert.equal(extended.data.maxRemediationCycles, 5);
    assert.match(extended.data.message, /3\/5 \(\+2\)/);

    const statePath = path.join(taskDir, 'harness-state.json');
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(st.cycleCount, 3);
    assert.equal(st.maxRemediationCycles, 5);

    // 監査ログに extraCycles と変更前後の上限が記録されている
    const auditLines = fs
      .readFileSync(path.join(taskDir, 'logs', 'harness-audit.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const extLog = auditLines.findLast((entry) => entry.event === 'resume');
    assert.equal(extLog.force, true);
    assert.equal(extLog.cycleCount, 3);
    assert.equal(extLog.extraCycles, 2);
    assert.equal(extLog.previousMaxRemediationCycles, 3);
    assert.equal(extLog.maxRemediationCycles, 5);

    // 4回目・5回目は成功し、6回目で再び ESCALATED
    for (let i = 4; i <= 5; i++) {
      const unf = runHarness(env.repoDir, ['unfreeze', '--reason', 'remediation']);
      assert.equal(unf.data.ok, true);
      assert.equal(unf.data.cycleCount, i);
      assert.equal(unf.data.maxRemediationCycles, 5);
      runHarness(env.repoDir, ['freeze']);
    }
    const esc3 = runHarness(env.repoDir, ['unfreeze', '--reason', 'remediation'], false);
    assert.equal(esc3.status, 2);
    assert.equal(esc3.data.escalated, true);
    assert.equal(esc3.data.cycleCount, 5);
    assert.equal(esc3.data.maxRemediationCycles, 5);
  } finally {
    env.cleanup();
  }
});
