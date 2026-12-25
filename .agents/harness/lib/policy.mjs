import fs from 'node:fs';
import path from 'node:path';
import { normalizePathForCompare, runGit, toPosixPath } from './common.mjs';

const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const SECRET_PATTERNS = [
  {
    name: 'AWS Access Key ID',
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    name: 'GitHub Personal Access Token',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g,
  },
  {
    name: 'GitHub Fine-grained PAT',
    regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  },
  {
    name: 'API Secret Key (sk-)',
    regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    name: 'Google API Key',
    regex: /\bAIza[0-9A-Za-z\-_]{35}\b/g,
  },
  {
    name: 'Slack Token',
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  },
  {
    name: 'Private Key Block',
    regex: /-----BEGIN (?:[A-Z0-9 ]+)?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+)?PRIVATE KEY-----|$)/g,
  },
  {
    name: 'Basic Auth Credentials in URL',
    regex: /\b(?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|ftp):\/\/[^:\s/@"'`<>]+:(?!\*+REDACTED\*+)(?!\$)(?!<)[^@\s/"'`<>$]{3,}@[^\s/"'`<>]+/gi,
  },
  {
    name: 'Bearer Token',
    regex: /\bBearer\s+(?!\*+REDACTED\*+)(?!\$)(?!<)(?:eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}|[A-Za-z0-9._~+/-]{20,}=*)\b/g,
  },
];

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * ログ・監査出力から秘密情報をマスクする。
 */
export function redactSecrets(text) {
  if (typeof text !== 'string' || !text) {
    return '';
  }
  let out = text;
  // 先にURLパスワード部・Bearerトークンを部分マスク（ホスト名等を残す）
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1***REDACTED***');
  out = out.replace(
    /((?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|ftp):\/\/[^:\s/]+):([^@\s]+)@/gi,
    '$1:***REDACTED***@'
  );
  for (const { regex } of SECRET_PATTERNS) {
    const fresh = new RegExp(regex.source, regex.flags);
    out = out.replace(fresh, '***REDACTED***');
  }
  return out;
}

/**
 * unified diffの追加行から高確度の秘密情報混入を検出する。
 * 戻り値には生の秘密情報値を含めない。
 */
export function detectSecretsInDiff(diffText) {
  if (typeof diffText !== 'string' || !diffText) {
    return [];
  }
  const findings = [];
  let currentFile = '(unknown)';
  const lines = diffText.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6);
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) {
      continue;
    }
    const added = line.slice(1);
    for (const { name, regex } of SECRET_PATTERNS) {
      const fresh = new RegExp(regex.source, regex.flags);
      if (fresh.test(added)) {
        findings.push({
          type: name,
          file: currentFile,
          lineNumber: i + 1,
        });
      }
    }
  }
  return findings;
}

/**
 * ステージング禁止パスパターンに該当するか判定する。
 */
export function isBlockedStagePath(relPosixPath, config) {
  const normalized = toPosixPath(relPosixPath).replace(/^\.\//, '');
  const patterns = config?.blockedStagePatterns || [];
  for (const rawPattern of patterns) {
    try {
      const re = new RegExp(rawPattern, 'i');
      if (re.test(normalized)) {
        return { blocked: true, pattern: rawPattern };
      }
    } catch {
      // 不正な正規表現はスキップ
    }
  }
  return { blocked: false, pattern: null };
}

/**
 * 対象パスが指定タスクの artifacts ディレクトリ配下にあるか判定する。
 * review.diff 自体は特別扱いするため除外できる。
 */
export function isInsideArtifactsTaskDir(absPath, repoRoot, config, taskId, options = {}) {
  if (!absPath || !repoRoot || !taskId) {
    return false;
  }
  const { allowReviewDiff = false } = options;
  const artifactsRoot = config?.artifactsRoot || 'artifacts/agent-quality';
  const taskDir = path.resolve(repoRoot, artifactsRoot, taskId);
  const resolvedTarget = path.resolve(absPath);

  const normTask = normalizePathForCompare(taskDir);
  const normTarget = normalizePathForCompare(resolvedTarget);

  if (normTarget !== normTask && !normTarget.startsWith(`${normTask}/`)) {
    return false;
  }
  if (!allowReviewDiff && /(^|\/)review\.diff$/i.test(normTarget)) {
    return false;
  }
  return true;
}

/**
 * ツールの引数オブジェクトから対象ファイルパス一覧を抽出する（複数ファイル指定にも対応）。
 */
export function extractToolTargetPaths(toolArgs) {
  if (!toolArgs || typeof toolArgs !== 'object') {
    return [];
  }
  const results = [];
  const candidates = [
    toolArgs.Path,
    toolArgs.TargetFile,
    toolArgs.AbsolutePath,
    toolArgs.path,
    toolArgs.file_path,
    toolArgs.filePath,
  ];
  for (const item of candidates) {
    if (typeof item === 'string' && item.trim()) {
      results.push(item.trim());
    }
  }
  for (const listKey of ['files', 'targets', 'paths', 'TargetFiles']) {
    const list = toolArgs[listKey];
    if (Array.isArray(list)) {
      for (const entry of list) {
        if (typeof entry === 'string' && entry.trim()) {
          results.push(entry.trim());
        } else if (entry && typeof entry === 'object') {
          const nested = extractToolTargetPath(entry);
          if (nested) {
            results.push(nested);
          }
        }
      }
    }
  }
  return [...new Set(results)];
}

/**
 * ツールの引数オブジェクトから対象ファイルパスを抽出する。
 */
export function extractToolTargetPath(toolArgs) {
  if (!toolArgs || typeof toolArgs !== 'object') {
    return '';
  }
  const candidates = [
    toolArgs.Path,
    toolArgs.TargetFile,
    toolArgs.AbsolutePath,
    toolArgs.path,
    toolArgs.file_path,
    toolArgs.filePath,
  ];
  for (const item of candidates) {
    if (typeof item === 'string' && item.trim()) {
      return item.trim();
    }
  }
  return '';
}

/**
 * ツールの引数オブジェクトからコマンドライン文字列を抽出する。
 */
export function extractCommandLine(toolArgs) {
  if (!toolArgs || typeof toolArgs !== 'object') {
    return '';
  }
  const candidates = [
    toolArgs.CommandLine,
    toolArgs.commandLine,
    toolArgs.command,
    toolArgs.Command,
  ];
  for (const item of candidates) {
    if (typeof item === 'string' && item.trim()) {
      return item.trim();
    }
  }
  return '';
}

/**
 * クォート内文字列を空クォート("")へ置換し、クォート外のシェルコメント(#以降)を除去する。
 * これにより grep "git reset --hard" のような誤検知と # artifacts/... によるコメント偽装を防ぐ。
 */
export function stripShellQuotedAndComments(cmd) {
  const input = String(cmd || '');
  let out = '';
  let quote = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        out += '""';
      }
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      out += ch + input[i + 1];
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /[\s;|&(]/.test(input[i - 1]))) {
      while (i < input.length && input[i] !== '\n') {
        i += 1;
      }
      if (i < input.length && input[i] === '\n') {
        out += '\n';
      }
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * 単独コマンドをクォート・エスケープ・コメント考慮でトークン配列へ分解する。
 */
export function tokenizeShellCommand(cmd) {
  const input = String(cmd || '');
  const tokens = [];
  let cur = '';
  let inToken = false;
  let quote = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        cur += input[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      cur += input[i + 1];
      inToken = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === '#' && !inToken) {
      break;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (inToken) {
    tokens.push(cur);
  }
  return tokens;
}

/**
 * コマンド文字列にクォート外のシェル連結演算子やコマンド置換が含まれないか検査する。
 */
function hasShellChainingOrSubstitution(cmd) {
  if (/[\r\n`]/.test(cmd) || /\$\(/.test(cmd)) {
    return true;
  }
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    const prev = i > 0 ? cmd[i - 1] : '';
    if (quote) {
      if (ch === quote && (quote === "'" || prev !== '\\')) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(prev))) {
      break;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '>' || ch === '<') {
      return true;
    }
  }
  return false;
}

/**
 * クォート外にファイル書き込みリダイレクト（/dev/null と FD複製 2>&1 を除く）が含まれるか判定する。
 */
function hasFileWriteRedirect(strippedCmd) {
  const re = /(?:^|[\s0-9&])(?:>>?|>\||&>|<>)\s*([^\s;&|]+)/g;
  let m;
  while ((m = re.exec(strippedCmd)) !== null) {
    const target = m[1];
    if (target === '/dev/null' || /^&\d+$/.test(target) || target === '&-') {
      continue;
    }
    return true;
  }
  // 末尾にターゲット無しまたは直後空白なしの > も念のため検知
  if (/(?:^|[\s0-9])(?:>>?|>\||&>)\s*$/.test(strippedCmd)) {
    return true;
  }
  return false;
}

/**
 * node ...harness.mjs <subcommand> を単独コマンドとして呼び出しているか解析する。
 * コマンド連結・パイプ・コマンド置換を含む場合はバイパス防止のため null を返す。
 */
function parsePureHarnessInvocation(cmd) {
  const trimmed = String(cmd || '').trim();
  if (!trimmed || hasShellChainingOrSubstitution(trimmed)) {
    return null;
  }
  const tokens = tokenizeShellCommand(trimmed);
  if (tokens.length < 2) {
    return null;
  }
  const nodeBin = toPosixPath(tokens[0]);
  if (!/(?:^|\/)node(?:\.exe)?$/i.test(nodeBin)) {
    return null;
  }
  const scriptRef = toPosixPath(tokens[1]);
  const isHarness =
    scriptRef === '.agents/harness/harness.mjs' ||
    scriptRef === 'harness/harness.mjs' ||
    scriptRef.endsWith('/.agents/harness/harness.mjs');
  if (!isHarness) {
    return null;
  }
  return { tokens, args: tokens.slice(2) };
}

/**
 * node ...harness.mjs <subcommand> を単独コマンドとして呼び出しているか判定する。
 */
export function isPureHarnessInvocation(cmd) {
  return Boolean(parsePureHarnessInvocation(cmd));
}

/**
 * ワークスペース内に review.diff が存在するか探索する。
 */
export function findReviewDiffFiles(repoRoot, config) {
  const found = [];
  if (!repoRoot) {
    return found;
  }
  const rootDiff = path.join(repoRoot, 'review.diff');
  if (fs.existsSync(rootDiff)) {
    found.push('review.diff');
  }
  const artifactsRoot = path.resolve(repoRoot, config?.artifactsRoot || 'artifacts/agent-quality');
  if (fs.existsSync(artifactsRoot)) {
    try {
      const entries = fs.readdirSync(artifactsRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const candidate = path.join(artifactsRoot, entry.name, 'review.diff');
          if (fs.existsSync(candidate)) {
            found.push(toPosixPath(path.relative(repoRoot, candidate)));
          }
        }
      }
    } catch {
      // 無視
    }
  }
  return found;
}

/**
 * 文字列をシェル連結演算子単位のコマンドセグメントに分割して評価できるようにする。
 */
function splitShellSegments(strippedCmd) {
  return String(strippedCmd || '')
    .split(/[\r\n]+|&&|\|\||[;|&]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function checkAlwaysDeniedCommand(cmd, repoRoot, config) {
  const stripped = stripShellQuotedAndComments(cmd);
  const segments = splitShellSegments(stripped);

  const destructiveGitRules = [
    {
      regex: /(?:^|\s)(?:\S+\/)?git\b.*\breset\b.*\s--hard\b/i,
      reason: 'git reset --hard は既存変更を破壊するため禁止されています。',
    },
    {
      regex: /(?:^|\s)(?:\S+\/)?git\b.*\bcheckout\b.*(?:\s--\s|\s+\.(?:\s|$)|HEAD\s+--|\s--force\b|\s-f(?:\s|$))/i,
      reason: '作業ツリーを上書き破棄する git checkout は禁止されています。',
    },
    {
      regex: /(?:^|\s)(?:\S+\/)?git\b.*\bswitch\b.*(?:\s--force\b|\s-f(?:\s|$)|\s--discard-changes\b)/i,
      reason: '作業ツリーを上書き破棄する git switch -f は禁止されています。',
    },
    {
      regex: /(?:^|\s)(?:\S+\/)?git\b.*\brestore\b.*(?:\s+\.(?:\s|$)|--source\b|\s--worktree\b|\s-W(?:\s|$))/i,
      reason: '作業ツリーを破棄する git restore は禁止されています。',
    },
    {
      regex: /(?:^|\s)(?:\S+\/)?git\b.*\bclean\b.*\s(?:-[a-zA-Z]*f|--force\b)/i,
      reason: '未追跡ファイルを削除する git clean -f は禁止されています。',
    },
    {
      regex: /(?:^|\s)(?:\S+\/)?git\b.*\bpush\b.*(?:\s--force\b|\s--force-with-lease\b|\s-f(?:\s|$)|\s\+[^\s]+)/i,
      reason: '履歴を上書きする git push --force / -f / +refspec は禁止されています。',
    },
    {
      regex: /(?:^|\s)(?:\S+\/)?git\b.*\bbranch\b.*\s-D\b/,
      reason: '強制ブランチ削除 git branch -D は禁止されています。',
    },
    {
      regex: /(?:^|\s)(?:\S+\/)?git\b.*\bfilter-branch\b/i,
      reason: '履歴書き換え git filter-branch は禁止されています。',
    },
  ];

  const catastrophicRules = [
    {
      regex: /(?:^|\s)rm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(?:\/(?:\*|\s|$)|~(?:\s|$)|\$HOME\b)/i,
      reason: '危険な再帰削除コマンド (rm -rf) は禁止されています。',
    },
    {
      regex: /(?:^|\s)rm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+(?:\/(?:\*|\s|$)|~(?:\s|$)|\$HOME\b)/i,
      reason: '危険な再帰削除コマンド (rm -fr) は禁止されています。',
    },
    {
      regex: /(?:^|\s)rm\b(?=.*(?:--recursive\b|\s-[a-zA-Z]*r))(?=.*(?:--force\b|\s-[a-zA-Z]*f)).*\s(?:\/(?:\*|\s|$)|~(?:\s|$)|\$HOME\b)/i,
      reason: '危険な再帰削除コマンド (rm --recursive --force) は禁止されています。',
    },
    {
      regex: /\b(?:Format-Volume|Clear-Disk)\b/i,
      reason: 'ディスク破壊コマンドは禁止されています。',
    },
  ];

  for (const seg of segments) {
    for (const rule of destructiveGitRules) {
      if (rule.regex.test(seg)) {
        return { decision: 'deny', reason: rule.reason };
      }
    }
    for (const rule of catastrophicRules) {
      if (rule.regex.test(seg)) {
        return { decision: 'deny', reason: rule.reason };
      }
    }
  }

  // DROP DATABASE / TABLE は SQL文字列内（例: psql -c "DROP TABLE ..."）で渡されるため生コマンドも対象（ただしgrep等の検索コマンドは除外）
  const firstToken = tokenizeShellCommand(cmd)[0] || '';
  const isReadOnlySearch = /^(?:grep|egrep|fgrep|rg|ag|ack|git)$/i.test(path.basename(firstToken));
  if (!isReadOnlySearch && /\bDROP\s+(?:DATABASE|TABLE)\b/i.test(cmd)) {
    return { decision: 'deny', reason: 'データベース・テーブル削除コマンドは禁止されています。' };
  }

  // review.diff の明示的ステージング禁止（クォート付き "review.diff" も検知）
  const rawSegments = String(cmd || '')
    .split(/[\r\n]+|&&|\|\||[;|&]/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const rawSeg of rawSegments) {
    const segTokens = tokenizeShellCommand(rawSeg);
    if (
      segTokens.length >= 3 &&
      /(?:^|\/)git$/i.test(toPosixPath(segTokens[0])) &&
      segTokens.includes('add') &&
      segTokens.some((t) => /(^|\/)review\.diff$/i.test(toPosixPath(t)))
    ) {
      return {
        decision: 'deny',
        reason: 'review.diff を git add することは禁止されています。Gate F 前に削除してください。',
      };
    }
  }

  // git commit 実行時の review.diff 残存・混入検査
  if (segments.some((seg) => /(?:^|\s)(?:\S+\/)?git\b.*\bcommit\b/i.test(seg))) {
    const remainingDiffs = findReviewDiffFiles(repoRoot, config);
    if (remainingDiffs.length > 0) {
      return {
        decision: 'deny',
        reason: `review.diff (${remainingDiffs.join(', ')}) が残存しているため git commit をブロックしました。削除してから実行してください。`,
      };
    }
    if (repoRoot) {
      const stagedRes = runGit(repoRoot, ['diff', '--cached', '--name-only'], {
        allowFailure: true,
      });
      if (stagedRes.ok && stagedRes.stdout) {
        const staged = stagedRes.stdout
          .split(/\r?\n/)
          .map((s) => toPosixPath(s.trim()))
          .filter(Boolean);
        const bad = staged.filter((p) => isBlockedStagePath(p, config).blocked);
        if (bad.length > 0) {
          return {
            decision: 'deny',
            reason: `禁止対象ファイル (${bad.join(', ')}) がステージングされているため git commit をブロックしました。`,
          };
        }
      }
    }
  }

  return null;
}

/**
 * シェルコマンドが単独かつ対象パスがすべてタスクの artifacts ディレクトリ配下（review.diff除く）のみか厳格判定する。
 */
function isCommandTargetingOnlyArtifacts(cmd, repoRoot, activeState, config) {
  if (!activeState?.taskId || !repoRoot) {
    return false;
  }
  if (hasShellChainingOrSubstitution(cmd)) {
    return false;
  }
  const tokens = tokenizeShellCommand(cmd);
  if (tokens.length < 2) {
    return false;
  }
  const pathArgs = tokens.slice(1).filter((t) => !t.startsWith('-'));
  if (pathArgs.length === 0) {
    return false;
  }
  return pathArgs.every((arg) => {
    const abs = path.isAbsolute(arg) ? path.resolve(arg) : path.resolve(repoRoot, arg);
    return isInsideArtifactsTaskDir(abs, repoRoot, config, activeState.taskId, {
      allowReviewDiff: false,
    });
  });
}

function isFrozenShellMutation(cmd) {
  const stripped = stripShellQuotedAndComments(cmd);
  if (hasFileWriteRedirect(stripped)) {
    return true;
  }
  const segments = splitShellSegments(stripped);
  const mutatingPatterns = [
    /(?:^|\s)(?:\S+\/)?git\b.*\b(?:apply|am|cherry-pick|merge|rebase|revert|checkout|switch|restore|reset|clean|rm|mv)\b/i,
    /(?:^|\s)sed\b.*\s-i(?:\S*|\s|$)/i,
    /(?:^|\s)perl\b.*\s-[a-zA-Z]*[ie]/i,
    /(?:^|\s)node(?:\.exe)?\b.*\s(?:-e|--eval|-p|--print)\b/i,
    /(?:^|\s)python3?\b.*\s-c\b/i,
    /(?:^|\s)ruby\b.*\s-e\b/i,
    /\b(?:Remove-Item|Set-Content|Add-Content|Out-File|Copy-Item|Move-Item|New-Item|Clear-Content|Rename-Item)\b/i,
    /(?:^|\s)(?:mv|rm|cp|truncate|tee|touch|chmod|chown|ln|dd|patch|install|mkdir|rmdir)\b/i,
  ];
  return segments.some((seg) => mutatingPatterns.some((re) => re.test(seg)));
}

function isHighRiskExternalCommand(cmd) {
  const stripped = stripShellQuotedAndComments(cmd);
  const segments = splitShellSegments(stripped);
  const externalPatterns = [
    /(?:^|\s)(?:npm|yarn|pnpm)\s+publish\b/i,
    /(?:^|\s)docker\s+push\b/i,
    /(?:^|\s)terraform\s+(?:apply|destroy)\b/i,
    /(?:^|\s)kubectl\s+(?:apply|delete|replace|patch)\b/i,
    /(?:^|\s)prisma\s+(?:db\s+push|migrate\s+deploy)\b/i,
  ];
  return segments.some((seg) => externalPatterns.some((re) => re.test(seg)));
}

/**
 * verify-run の --cmd 文字列をトークン列から抽出する。
 */
function extractVerifyRunCmdArg(args) {
  if (!Array.isArray(args) || args[0] !== 'verify-run') {
    return null;
  }
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--cmd' && i + 1 < args.length) {
      return args[i + 1];
    }
    if (args[i].startsWith('--cmd=')) {
      return args[i].slice('--cmd='.length);
    }
  }
  return null;
}

/**
 * harness.mjs verify-run 用に検証コマンドの非破壊性を事前検査する。
 */
export function validateVerifyCommand(cmd, options = {}) {
  const { frozen = false } = options;
  const trimmed = String(cmd || '').trim();
  if (!trimmed) {
    return { ok: false, reason: '実行コマンドが空です。' };
  }

  const alwaysDenied = checkAlwaysDeniedCommand(trimmed, null, null);
  if (alwaysDenied) {
    return { ok: false, reason: `verify-run 禁止コマンド: ${alwaysDenied.reason}` };
  }

  if (isHighRiskExternalCommand(trimmed)) {
    return {
      ok: false,
      reason: `verify-run では外部公開・デプロイ・マイグレーションコマンドを実行できません: ${trimmed}`,
    };
  }

  const stripped = stripShellQuotedAndComments(trimmed);
  const segments = splitShellSegments(stripped);
  const extraBlocked = [
    /(?:^|\s)(?:\S+\/)?git\b.*\b(?:commit|push|add|reset|clean|checkout|switch|restore|apply|merge|rebase|revert|rm|mv)\b/i,
    /(?:^|\s)rm\b.*\s(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive|--force)/i,
  ];
  for (const seg of segments) {
    if (extraBlocked.some((re) => re.test(seg))) {
      return {
        ok: false,
        reason: `verify-run では破壊的またはリポジトリ変更を伴うコマンドを実行できません: ${trimmed}`,
      };
    }
  }

  if (frozen && isFrozenShellMutation(trimmed)) {
    return {
      ok: false,
      reason: `差分凍結中のため verify-run でファイル変更を伴うコマンドは実行できません: ${trimmed}`,
    };
  }

  return { ok: true };
}

/**
 * Antigravity PreToolUse Hook のための統一ポリシー評価。
 */
export function evaluatePreToolUse({ toolName, toolArgs, repoRoot, config, activeState }) {
  const normalizedTool = String(toolName || '')
    .toLowerCase()
    .replace(/^cortex_step_type_/, '');
  const defaultAllow = { decision: config?.defaultPassDecision || 'allow' };

  if (WRITE_TOOLS.has(normalizedTool)) {
    const rawTargets = extractToolTargetPaths(toolArgs);
    if (rawTargets.length === 0) {
      return defaultAllow;
    }

    let askDecision = null;
    for (const rawTarget of rawTargets) {
      const absTarget = path.isAbsolute(rawTarget)
        ? path.resolve(rawTarget)
        : path.resolve(repoRoot || process.cwd(), rawTarget);
      const relPosix = repoRoot ? toPosixPath(path.relative(repoRoot, absTarget)) : toPosixPath(rawTarget);

      if (activeState?.status === 'IN_PROGRESS' && /(^|\/)review\.diff$/i.test(relPosix)) {
        return {
          decision: 'deny',
          reason:
            'review.diff はハーネス (harness.mjs freeze) 専用の出力であり手動編集できません。',
        };
      }

      if (activeState?.status === 'IN_PROGRESS' && activeState?.frozen === true) {
        const inTaskArtifacts = isInsideArtifactsTaskDir(
          absTarget,
          repoRoot,
          config,
          activeState.taskId,
          { allowReviewDiff: false }
        );
        if (!inTaskArtifacts) {
          return {
            decision: 'deny',
            reason: `差分凍結中です (Task: ${activeState.taskId}, Round: ${activeState.round})。Gate Dレビュー・監査中はソースや設定を変更できません。修正が必要な場合は "node .agents/harness/harness.mjs unfreeze --reason remediation" を実行してください。`,
          };
        }
      }

      if (
        activeState?.status === 'IN_PROGRESS' &&
        activeState?.existingDirtyFiles &&
        Object.prototype.hasOwnProperty.call(activeState.existingDirtyFiles, relPosix)
      ) {
        askDecision = {
          decision: 'force_ask',
          reason: `ファイル "${relPosix}" にはタスク開始前からのユーザー既存変更が含まれています。上書き編集してよいかユーザー確認が必要です。`,
        };
      }
    }

    return askDecision || defaultAllow;
  }

  if (normalizedTool === 'run_command') {
    const cmd = extractCommandLine(toolArgs);
    if (!cmd) {
      return defaultAllow;
    }

    // 純粋なハーネスCLI呼び出しは単独コマンドのみ許可（ただし verify-run の --cmd 中身は厳格検査する）
    const parsedHarness = parsePureHarnessInvocation(cmd);
    if (parsedHarness) {
      const innerVerifyCmd = extractVerifyRunCmdArg(parsedHarness.args);
      if (innerVerifyCmd !== null) {
        const safety = validateVerifyCommand(innerVerifyCmd, {
          frozen: Boolean(activeState?.status === 'IN_PROGRESS' && activeState?.frozen === true),
        });
        if (!safety.ok) {
          return { decision: 'deny', reason: safety.reason };
        }
      }
      return defaultAllow;
    }

    const alwaysDenied = checkAlwaysDeniedCommand(cmd, repoRoot, config);
    if (alwaysDenied) {
      return alwaysDenied;
    }

    const stripped = stripShellQuotedAndComments(cmd);
    const segments = splitShellSegments(stripped);

    if (activeState?.status === 'IN_PROGRESS') {
      if (
        segments.some((seg) =>
          /(?:^|\s)(?:\S+\/)?git\b.*\badd\b.*(?:\s-A\b|\s--all\b|\s+\.(?:\s|$))/i.test(seg)
        )
      ) {
        return {
          decision: 'deny',
          reason:
            'アクティブタスク中の git add -A / git add . は既存変更や品質記録を誤混入させるため禁止されています。Gate F で "node .agents/harness/harness.mjs release" を使用してください。',
        };
      }

      if (
        segments.some(
          (seg) =>
            /(?:^|\s)(?:\S+\/)?git\b.*\bcommit\b/i.test(seg) ||
            /(?:^|\s)(?:\S+\/)?git\b.*\bpush\b/i.test(seg)
        )
      ) {
        return {
          decision: 'deny',
          reason:
            'アクティブタスク中の直接の git commit / git push は品質ゲート回避を防ぐため禁止されています。Gate A〜E 合格後に "node .agents/harness/harness.mjs release" を実行してください。',
        };
      }

      if (activeState.frozen === true && isFrozenShellMutation(cmd)) {
        if (!isCommandTargetingOnlyArtifacts(cmd, repoRoot, activeState, config)) {
          return {
            decision: 'deny',
            reason: `差分凍結中 (Task: ${activeState.taskId}) のため、ファイルを変更するシェルコマンドは禁止されています。修正するには "node .agents/harness/harness.mjs unfreeze --reason remediation" を実行してください。`,
          };
        }
      }
    } else {
      // タスク外であっても保護ブランチへの直接pushは確認を要求
      const protectedList = config?.protectedBranches || ['main', 'master'];
      const escapedList = protectedList.map((b) => escapeRegExp(b)).filter(Boolean);
      const pushSegs = segments.filter((seg) => /(?:^|\s)(?:\S+\/)?git\b.*\bpush\b/i.test(seg));
      if (pushSegs.length > 0 && escapedList.length > 0) {
        const pushProtectedRe = new RegExp(
          `(?:^|\\s|:)(?:${escapedList.join('|')})(?:\\s|$)`,
          'i'
        );
        if (pushSegs.some((seg) => pushProtectedRe.test(seg))) {
          return {
            decision: 'force_ask',
            reason: '保護ブランチへの直接 git push にはユーザー確認が必要です。',
          };
        }
        // ブランチ名省略の git push で現在ブランチが保護ブランチの場合も確認を要求
        if (repoRoot) {
          const curRes = runGit(repoRoot, ['symbolic-ref', '--short', '-q', 'HEAD'], {
            allowFailure: true,
          });
          const curBranch = curRes.ok ? curRes.stdout.trim() : '';
          if (curBranch && protectedList.includes(curBranch)) {
            return {
              decision: 'force_ask',
              reason: `現在チェックアウト中の保護ブランチ "${curBranch}" への git push にはユーザー確認が必要です。`,
            };
          }
        }
      }
    }

    if (isHighRiskExternalCommand(cmd)) {
      return {
        decision: 'force_ask',
        reason: '外部環境への公開・デプロイ・破壊的マイグレーションコマンドにはユーザー確認が必要です。',
      };
    }

    return defaultAllow;
  }

  return defaultAllow;
}
