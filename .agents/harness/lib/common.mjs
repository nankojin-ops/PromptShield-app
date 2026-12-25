import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const HARNESS_DIR = path.resolve(__dirname, '..');
export const AGENTS_DIR = path.resolve(HARNESS_DIR, '..');

const DEFAULT_CONFIG = {
  version: '2.0.0',
  artifactsRoot: 'artifacts/agent-quality',
  templatesDir: 'TEMPLATES',
  protectedBranches: ['main', 'master'],
  branchPrefix: 'agent/',
  defaultRemote: 'origin',
  maxRemediationCycles: 3,
  gitignoreEntries: ['review.diff', '**/review.diff', 'artifacts/agent-quality/'],
  blockedStagePatterns: [
    '(^|/)review\\.diff$',
    '^artifacts/agent-quality/',
    '(^|/)\\.env($|\\.(?!example$|sample$|template$))',
    '\\.(pem|key|p12|pfx)$',
    '(^|/)(id_rsa|id_ed25519|credentials\\.json)$',
  ],
  defaultPassDecision: 'allow',
};

/**
 * WindowsバックスラッシュをPOSIXスラッシュに正規化する。
 */
export function toPosixPath(p) {
  return String(p || '').replace(/\\/g, '/');
}

/**
 * OSに応じたパス比較用の正規化文字列を返す。
 */
export function normalizePathForCompare(p) {
  const resolved = toPosixPath(path.resolve(p));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * 指定されたヒントパス（またはCWD）からリポジトリルートを解決する。
 * Git管理下であればトップレベルを優先し、Git外なら `.agents/` を持つ親ディレクトリを返す。
 */
export function resolveRepoRoot(hintPath) {
  let startDir = hintPath ? path.resolve(hintPath) : process.cwd();
  try {
    if (fs.existsSync(startDir) && fs.statSync(startDir).isFile()) {
      startDir = path.dirname(startDir);
    }
  } catch {
    startDir = process.cwd();
  }

  try {
    const out = execFileSync(
      'git',
      ['-c', 'core.quotepath=false', 'rev-parse', '--show-toplevel'],
      {
        cwd: startDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      }
    );
    const trimmed = out.trim();
    if (trimmed) {
      return path.resolve(trimmed);
    }
  } catch {
    // Git管理外の場合は親ディレクトリ走査へフォールバックする
  }

  let current = startDir;
  while (true) {
    if (fs.existsSync(path.join(current, '.agents'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  // 最終フォールバック: ハーネス自身の配置場所から推定する
  const fromAgents = path.resolve(AGENTS_DIR, '..');
  if (fs.existsSync(path.join(fromAgents, '.agents'))) {
    return fromAgents;
  }
  return startDir;
}

/**
 * ハーネス設定ファイルを読み込み、デフォルト値とマージして返す。
 */
export function loadConfig(repoRoot) {
  const candidates = [];
  if (repoRoot) {
    candidates.push(path.join(repoRoot, '.agents', 'harness', 'config.json'));
  }
  candidates.push(path.join(HARNESS_DIR, 'config.json'));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
        return {
          ...DEFAULT_CONFIG,
          ...parsed,
          protectedBranches: Array.isArray(parsed.protectedBranches)
            ? parsed.protectedBranches
            : DEFAULT_CONFIG.protectedBranches,
          gitignoreEntries: Array.isArray(parsed.gitignoreEntries)
            ? parsed.gitignoreEntries
            : DEFAULT_CONFIG.gitignoreEntries,
          blockedStagePatterns: Array.isArray(parsed.blockedStagePatterns)
            ? parsed.blockedStagePatterns
            : DEFAULT_CONFIG.blockedStagePatterns,
        };
      } catch {
        // 破損時は次の候補またはデフォルトへフォールバック
      }
    }
  }
  return { ...DEFAULT_CONFIG };
}

/**
 * Gitコマンドをシェルを介さず安全に実行する。
 */
export function runGit(repoRoot, args, options = {}) {
  const { input, allowFailure = false, rawBuffer = false, env: extraEnv = null } = options;
  try {
    const stdout = execFileSync(
      'git',
      ['-c', 'core.quotepath=false', ...args],
      {
        cwd: repoRoot,
        encoding: rawBuffer ? 'buffer' : 'utf8',
        input,
        maxBuffer: 50 * 1024 * 1024,
        stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...(extraEnv || {}), GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      }
    );
    return { ok: true, status: 0, stdout, stderr: '' };
  } catch (err) {
    const stdout = err.stdout
      ? rawBuffer
        ? err.stdout
        : err.stdout.toString('utf8')
      : rawBuffer
        ? Buffer.alloc(0)
        : '';
    const stderr = err.stderr ? err.stderr.toString('utf8') : err.message;
    const status = typeof err.status === 'number' ? err.status : 1;
    if (!allowFailure) {
      const detail = stderr.trim() || stdout.toString().trim() || `git ${args.join(' ')} failed`;
      const error = new Error(detail);
      error.status = status;
      error.stdout = stdout;
      error.stderr = stderr;
      throw error;
    }
    return { ok: false, status, stdout, stderr };
  }
}

/**
 * git worktree / サブモジュール環境も含めて .git 配下パス（例: info/exclude）を正しく解決する。
 */
export function resolveGitPath(repoRoot, gitSubPath) {
  const res = runGit(repoRoot, ['rev-parse', '--git-path', gitSubPath], { allowFailure: true });
  if (res.ok && res.stdout.trim()) {
    const raw = res.stdout.trim();
    return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(repoRoot, raw);
  }
  return path.resolve(repoRoot, '.git', gitSubPath);
}

/**
 * 指定ディレクトリが有効なGitリポジトリ（または作業ツリー）か判定する。
 */
export function isGitRepo(repoRoot) {
  const res = runGit(repoRoot, ['rev-parse', '--is-inside-work-tree'], { allowFailure: true });
  return res.ok && res.stdout.trim() === 'true';
}

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256Text(str) {
  return crypto.createHash('sha256').update(Buffer.from(String(str), 'utf8')).digest('hex');
}

export function sha256File(absPath) {
  const buf = fs.readFileSync(absPath);
  return sha256Buffer(buf);
}

/**
 * Task IDをファイルシステム・ブランチ名として安全な形式へ正規化する。
 * パストラバーサルを含む不正入力は拒否する。
 */
export function sanitizeTaskId(raw) {
  const value = String(raw || '').trim();
  if (!value) {
    throw new Error('task-id が空です。');
  }
  if (value.includes('..') || value.includes('/') || value.includes('\\')) {
    throw new Error(`task-id に不正なパス区切りが含まれています: ${value}`);
  }
  const normalized = value.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!normalized || normalized === '.' || normalized === '..') {
    throw new Error(`task-id を正規化できませんでした: ${value}`);
  }
  return normalized;
}

export function getArtifactsRoot(repoRoot, config) {
  return path.resolve(repoRoot, config.artifactsRoot || 'artifacts/agent-quality');
}

export function getActivePointerPath(repoRoot, config) {
  return path.join(getArtifactsRoot(repoRoot, config), 'active-task.json');
}

export function getTaskDir(repoRoot, config, taskId) {
  return path.join(getArtifactsRoot(repoRoot, config), sanitizeTaskId(taskId));
}

export function getStatePath(repoRoot, config, taskId) {
  return path.join(getTaskDir(repoRoot, config, taskId), 'harness-state.json');
}

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

/**
 * アトミック書き込み（一時ファイルへ書き出してリネーム）でJSONファイルを保存する。
 */
export function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const nonce = crypto.randomBytes(4).toString('hex');
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${nonce}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function writeActivePointer(repoRoot, config, taskId) {
  writeJsonAtomic(getActivePointerPath(repoRoot, config), {
    taskId: sanitizeTaskId(taskId),
    updatedAt: new Date().toISOString(),
  });
}

export function readActiveTaskId(repoRoot, config) {
  const ptr = readJsonSafe(getActivePointerPath(repoRoot, config));
  if (ptr && typeof ptr.taskId === 'string' && ptr.taskId.trim()) {
    try {
      return sanitizeTaskId(ptr.taskId);
    } catch {
      return null;
    }
  }
  return null;
}

export function readState(repoRoot, config, taskId) {
  const resolvedId = taskId ? sanitizeTaskId(taskId) : readActiveTaskId(repoRoot, config);
  if (!resolvedId) {
    return null;
  }
  return readJsonSafe(getStatePath(repoRoot, config, resolvedId));
}

export function readActiveTask(repoRoot, config) {
  const taskId = readActiveTaskId(repoRoot, config);
  if (!taskId) {
    return null;
  }
  return readState(repoRoot, config, taskId);
}

export function writeState(repoRoot, config, state) {
  if (!state || !state.taskId) {
    throw new Error('state.taskId が指定されていません。');
  }
  const updated = {
    ...state,
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(getStatePath(repoRoot, config, updated.taskId), updated);
  return updated;
}

/**
 * 監査ログ（JSONL）へ1行追記する。失敗してもメイン処理は止めない。
 */
export function appendAuditLog(repoRoot, config, taskId, entry) {
  if (!repoRoot || !taskId) {
    return;
  }
  try {
    const logsDir = path.join(getTaskDir(repoRoot, config, taskId), 'logs');
    ensureDir(logsDir);
    const logPath = path.join(logsDir, 'harness-audit.jsonl');
    const line = JSON.stringify({
      timestamp: new Date().toISOString(),
      ...entry,
    });
    fs.appendFileSync(logPath, `${line}\n`, 'utf8');
  } catch {
    // 監査ログ書き込み失敗ではツールやHookを落とさない
  }
}

/**
 * Hookスクリプト向けに標準入力からJSONを読み取る。空または不正JSON時は {} を返す。
 */
export function readStdinJson() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * テンプレートディレクトリを探索して絶対パスを返す。
 */
export function resolveTemplatesDir(repoRoot, config) {
  const rel = config.templatesDir || 'TEMPLATES';
  const candidates = [
    path.resolve(repoRoot, rel),
    path.resolve(repoRoot, '.agents', rel),
    path.resolve(AGENTS_DIR, '..', rel),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      return dir;
    }
  }
  return null;
}
