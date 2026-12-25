import fs from 'node:fs';
import path from 'node:path';
import { getTaskDir } from './common.mjs';
import { verifyFreeze } from './git-ops.mjs';
import { findReviewDiffFiles } from './policy.mjs';

const PLACEHOLDER_PATTERNS = [
  /^PENDING$/i,
  /^TBD$/i,
  /^TODO$/i,
  /^Draft\s*\/\s*Challenged\s*\/\s*Approved\s*\/\s*Rework$/i,
  /^Low\s*\/\s*Medium\s*\/\s*High\s*\/\s*Critical$/i,
  /^Yes\s*\/\s*No$/i,
  /^PASS\s*\/\s*PASS_WITH_ACCEPTED_RISK\s*\/\s*FAIL$/i,
  /^PASS\s*\/\s*FAIL\s*\/\s*INCOMPLETE$/i,
  /^\[.*\]$/,
  /^<.*>$/,
];

function stripHtmlComments(value) {
  return String(value || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
}

function isPlaceholder(value) {
  const trimmed = stripHtmlComments(value);
  if (!trimmed) {
    return true;
  }
  return PLACEHOLDER_PATTERNS.some((re) => re.test(trimmed));
}

/**
 * 補足括弧やコメントが付いた値（例: "Approved (反証済み)", "PASS (TST-001)"）でも
 * 先頭トークンが規定選択肢と一致すれば許容する。未選択テンプレート ("PASS / FAIL" 等) は除外する。
 */
function matchesLeadingChoice(value, allowedPattern) {
  const clean = stripHtmlComments(value).trim();
  if (!clean || isPlaceholder(clean)) {
    return false;
  }
  if (/^[A-Za-z0-9_-]+\s*\/\s*[A-Za-z0-9_-]+/.test(clean)) {
    return false;
  }
  const re = new RegExp(`^(?:${allowedPattern})(?=$|[\\s(（\\[:：,、-])`, 'i');
  return re.test(clean);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * `- Label: value` または `- **Label**: value` 形式のメタフィールドを抽出する。
 * プレースホルダー未記入のままの場合は空文字を返す。
 */
export function extractMetaField(md, label) {
  if (!md) {
    return '';
  }
  const re = new RegExp(
    `^\\s*[-*]\\s+(?:\\*\\*)?${escapeRegExp(label)}(?:\\*\\*)?\\s*:\\s*(.*)$`,
    'im'
  );
  const match = md.match(re);
  if (!match) {
    return '';
  }
  const raw = stripHtmlComments(match[1]);
  return isPlaceholder(raw) ? '' : raw;
}

/**
 * 指定された見出し (## Heading) の直下セクション本文を抽出する。
 */
export function extractSection(md, headingTitle) {
  if (!md) {
    return '';
  }
  const lines = md.split(/\r?\n/);
  const target = headingTitle.trim().toLowerCase();
  let collecting = false;
  const buf = [];

  for (const line of lines) {
    const h2 = line.match(/^##\s+(.+?)\s*$/);
    if (h2) {
      if (collecting) {
        break;
      }
      if (h2[1].trim().toLowerCase() === target) {
        collecting = true;
      }
      continue;
    }
    if (collecting) {
      buf.push(line);
    }
  }
  return buf.join('\n').trim();
}

/**
 * テキスト内に指定ID（例: AC-1, FIND-001）が独立トークンとして含まれるか判定する。
 * 部分一致（AC-1 が AC-10 にマッチ等）を防止する。
 */
function containsIdentifierToken(text, id) {
  if (!text || !id) {
    return false;
  }
  const re = new RegExp(`(?<![A-Z0-9_-])${escapeRegExp(id)}(?![A-Z0-9_-])`, 'i');
  return re.test(String(text));
}

/**
 * Markdownファイル内のテーブルをすべてパースして返す。
 * - セル内のエスケープパイプ (\|) やバッククォート内パイプ (`a | b`) を列区切りと誤認しない。
 * - テーブル直下や行間に挿入された HTML コメント行 (<!-- ... -->) をスキップして後続行を読み取る。
 */
export function parseMarkdownTables(md) {
  if (!md) {
    return [];
  }
  const lines = md.split(/\r?\n/);
  const tables = [];

  const splitRow = (rowLine) => {
    let trimmed = rowLine.trim();
    if (trimmed.startsWith('|')) {
      trimmed = trimmed.slice(1);
    }
    if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) {
      trimmed = trimmed.slice(0, -1);
    }
    const cells = [];
    let cur = '';
    let inCode = false;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (ch === '\\' && i + 1 < trimmed.length && trimmed[i + 1] === '|') {
        cur += '|';
        i += 1;
        continue;
      }
      if (ch === '`') {
        inCode = !inCode;
        cur += ch;
        continue;
      }
      if (ch === '|' && !inCode) {
        cells.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  };

  const isSeparatorRow = (rowLine) => {
    if (!rowLine.includes('|')) {
      return false;
    }
    const cells = splitRow(rowLine);
    return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
  };

  const isHtmlCommentLine = (line) => /^<!--[\s\S]*-->$/.test(line.trim());

  for (let i = 0; i < lines.length - 1; i++) {
    const headerLine = lines[i];
    const sepLine = lines[i + 1];
    if (!headerLine.trim().startsWith('|') || !isSeparatorRow(sepLine)) {
      continue;
    }
    const headers = splitRow(headerLine);
    const rows = [];
    let j = i + 2;
    while (j < lines.length) {
      const curLine = lines[j].trim();
      if (isHtmlCommentLine(curLine)) {
        j += 1;
        continue;
      }
      if (!curLine.startsWith('|')) {
        break;
      }
      const cells = splitRow(lines[j]);
      const obj = {};
      headers.forEach((h, idx) => {
        obj[h] = cells[idx] !== undefined ? cells[idx] : '';
      });
      rows.push(obj);
      j += 1;
    }
    tables.push({ headers, rows });
    i = j - 1;
  }
  return tables;
}

function readTaskFile(taskDir, filename, errors) {
  const fullPath = path.join(taskDir, filename);
  if (!fs.existsSync(fullPath)) {
    errors.push(`必須ファイル ${filename} が存在しません (${fullPath})。`);
    return null;
  }
  return fs.readFileSync(fullPath, 'utf8');
}

function getFilledRowsByIdPrefix(md, idColumnNames, prefix, requiredContentColumns = []) {
  const tables = parseMarkdownTables(md);
  const matched = [];
  const idRe = new RegExp(`^${escapeRegExp(prefix)}-\\d+`, 'i');

  for (const tbl of tables) {
    const idKey = tbl.headers.find((h) =>
      idColumnNames.some((cand) => h.toLowerCase() === cand.toLowerCase())
    );
    if (!idKey) {
      continue;
    }
    for (const row of tbl.rows) {
      const idVal = String(row[idKey] || '').trim();
      if (!idRe.test(idVal)) {
        continue;
      }
      if (requiredContentColumns.length > 0) {
        const hasRequiredContent = requiredContentColumns.some((colName) => {
          const matchedHeader = tbl.headers.find(
            (h) => h.toLowerCase() === colName.toLowerCase()
          );
          if (!matchedHeader) {
            return false;
          }
          const val = String(row[matchedHeader] || '').trim();
          return Boolean(val && !isPlaceholder(val));
        });
        if (!hasRequiredContent) {
          continue;
        }
      }
      const otherValues = Object.entries(row)
        .filter(([k]) => k !== idKey)
        .map(([, v]) => String(v || '').trim())
        .filter((v) => v && !isPlaceholder(v));
      if (otherValues.length > 0) {
        matched.push({ id: idVal.toUpperCase(), row });
      }
    }
  }
  return matched;
}

function assertAllAcMentioned(acIds, md, targetFilename, errors) {
  const cleanMd = stripHtmlComments(md);
  const missing = acIds.filter((ac) => !containsIdentifierToken(cleanMd, ac));
  if (missing.length > 0) {
    errors.push(
      `${targetFilename} に受入条件ID (${missing.join(', ')}) のトレーサビリティ記載が不足しています。`
    );
  }
}

function validatePreflight(taskDir, state) {
  const errors = [];
  const md = readTaskFile(taskDir, 'task-brief.md', errors);
  if (!md) {
    return { ok: false, errors, acIds: [] };
  }

  const docTaskId = extractMetaField(md, 'Task ID');
  if (!docTaskId) {
    errors.push('task-brief.md の "Task ID" が未記入です。');
  } else if (state?.taskId && docTaskId !== state.taskId) {
    errors.push(
      `task-brief.md の Task ID (${docTaskId}) が状態ファイルの Task ID (${state.taskId}) と一致しません。`
    );
  }

  const risk = extractMetaField(md, 'Risk level');
  if (!matchesLeadingChoice(risk, 'Low|Medium|High|Critical')) {
    errors.push(
      'task-brief.md の "Risk level" を Low / Medium / High / Critical のいずれか1つに確定してください。'
    );
  }

  const reqs = getFilledRowsByIdPrefix(md, ['Requirement ID', 'REQ ID'], 'REQ');
  if (reqs.length === 0) {
    errors.push('task-brief.md の Functional requirements に有効な REQ-xxx 行を1件以上記入してください。');
  }

  const acRows = getFilledRowsByIdPrefix(md, ['Acceptance ID', 'AC ID'], 'AC');
  if (acRows.length === 0) {
    errors.push('task-brief.md の Acceptance criteria に有効な AC-xxx 行を1件以上記入してください。');
  }

  return {
    ok: errors.length === 0,
    errors,
    acIds: [...new Set(acRows.map((r) => r.id))],
  };
}

function validateGateA(taskDir, state) {
  const pre = validatePreflight(taskDir, state);
  const errors = [...pre.errors];
  const md = readTaskFile(taskDir, 'design.md', errors);
  if (!md) {
    return { ok: false, errors, acIds: pre.acIds };
  }

  const status = extractMetaField(md, 'Status');
  if (!matchesLeadingChoice(status, 'Approved')) {
    errors.push(`design.md の Status が "Approved" ではありません (現在: "${status || '未記入'}")。`);
  }

  const proposed = extractSection(md, 'Proposed architecture');
  if (!proposed || isPlaceholder(proposed)) {
    errors.push('design.md の "Proposed architecture" セクションが未記入です。');
  }

  const challenge = extractSection(md, 'Design challenge findings');
  const challengeTables = parseMarkdownTables(challenge);
  const hasChallengeRow = challengeTables.some((t) =>
    t.rows.some((r) => Object.values(r).some((v) => String(v || '').trim() && !isPlaceholder(v)))
  );
  const hasChallengeProse = stripHtmlComments(challenge)
    .split(/\r?\n/)
    .some((l) => {
      const t = l.trim();
      return t && !t.startsWith('|') && !isPlaceholder(t);
    });
  if (!hasChallengeRow && !hasChallengeProse) {
    errors.push(
      'design.md の "Design challenge findings" に design-challenger による反証結果（または確認観点と残存リスク）が未記入です。'
    );
  }

  if (pre.acIds.length > 0) {
    assertAllAcMentioned(pre.acIds, md, 'design.md', errors);
  }

  return { ok: errors.length === 0, errors, acIds: pre.acIds };
}

function validateGateB(taskDir, state) {
  const prev = validateGateA(taskDir, state);
  const errors = [...prev.errors];

  const planMd = readTaskFile(taskDir, 'task-plan.md', errors);
  const matrixMd = readTaskFile(taskDir, 'test-matrix.md', errors);

  if (planMd) {
    const tasks = getFilledRowsByIdPrefix(planMd, ['Task', 'Task ID'], 'TASK', [
      'Scope / files',
      'Done when',
    ]);
    if (tasks.length === 0) {
      errors.push('task-plan.md に有効な TASK-xxx 行（Scope / files または Done when 記入済み）を1件以上記入してください。');
    }
  }

  if (matrixMd) {
    const beforeImpl = extractMetaField(matrixMd, 'Designed before implementation');
    if (!matchesLeadingChoice(beforeImpl, 'Yes')) {
      errors.push(
        `test-matrix.md の "Designed before implementation" が "Yes" ではありません (現在: "${beforeImpl || '未記入'}")。`
      );
    }
    const blind = extractMetaField(matrixMd, 'Source-code-blind');
    if (!matchesLeadingChoice(blind, 'Yes')) {
      errors.push(
        `test-matrix.md の "Source-code-blind" が "Yes" ではありません (現在: "${blind || '未記入'}")。`
      );
    }
    const tstRows = getFilledRowsByIdPrefix(matrixMd, ['Test ID'], 'TST', [
      'Input / Steps',
      'Expected result',
    ]);
    if (tstRows.length === 0) {
      errors.push('test-matrix.md に有効な TST-xxx 行（Input / Steps または Expected result 記入済み）を1件以上記入してください。');
    }
    if (prev.acIds.length > 0) {
      assertAllAcMentioned(prev.acIds, matrixMd, 'test-matrix.md', errors);
    }
  }

  return { ok: errors.length === 0, errors, acIds: prev.acIds };
}

function validateGateC(repoRoot, config, taskDir, state) {
  const prev = validateGateB(taskDir, state);
  const errors = [...prev.errors];

  if (!state?.frozen) {
    errors.push('差分が凍結されていません。先に "node .agents/harness/harness.mjs freeze" を実行してください。');
  }

  const reviewDiffPath = path.join(taskDir, 'review.diff');
  if (!fs.existsSync(reviewDiffPath)) {
    errors.push(`凍結差分ファイル ${reviewDiffPath} が存在しません。`);
  } else {
    const diffBody = fs.readFileSync(reviewDiffPath, 'utf8').trim();
    if (!diffBody) {
      errors.push('review.diff が空です。実装変更が存在しません。');
    }
  }

  if (!Array.isArray(state?.frozenFiles) || state.frozenFiles.length === 0) {
    errors.push('凍結対象ファイルが 0 件です。タスク変更が検出されていません。');
  }

  const freezeCheck = verifyFreeze(repoRoot, config, state);
  if (!freezeCheck.ok) {
    errors.push(`凍結スナップショット一致検証失敗: ${freezeCheck.reason}`);
  }

  return { ok: errors.length === 0, errors, acIds: prev.acIds };
}

function parseFindingsVerdicts(findingsMd) {
  return {
    round: extractMetaField(findingsMd, 'Review round'),
    targetRevision: extractMetaField(findingsMd, 'Target revision'),
    frozenTreeHash: extractMetaField(findingsMd, 'Frozen tree hash'),
    codeVerdict: extractMetaField(findingsMd, 'code-reviewer verdict'),
    secVerdict: extractMetaField(findingsMd, 'security-reviewer verdict'),
  };
}

function validateGateD(repoRoot, config, taskDir, state) {
  const prev = validateGateC(repoRoot, config, taskDir, state);
  const errors = [...prev.errors];

  const findingsMd = readTaskFile(taskDir, 'findings.md', errors);
  const verifMd = readTaskFile(taskDir, 'verification.md', errors);

  if (findingsMd) {
    const meta = parseFindingsVerdicts(findingsMd);
    if (!meta.round || Number(meta.round) !== Number(state?.round || 1)) {
      errors.push(
        `findings.md の Review round (${meta.round || '未記入'}) が現在のラウンド (${state?.round || 1}) と一致しません。`
      );
    }
    if (!meta.frozenTreeHash) {
      errors.push('findings.md の "Frozen tree hash" が未記入です。');
    } else if (state?.frozenTreeHash && meta.frozenTreeHash !== state.frozenTreeHash) {
      errors.push(
        `findings.md の Frozen tree hash (${meta.frozenTreeHash}) が凍結ハッシュ (${state.frozenTreeHash}) と一致しません。`
      );
    }
    if (!matchesLeadingChoice(meta.codeVerdict, 'PASS|PASS_WITH_ACCEPTED_RISK|FAIL')) {
      errors.push(
        `findings.md の "code-reviewer verdict" を PASS / PASS_WITH_ACCEPTED_RISK / FAIL のいずれかで記入してください。`
      );
    }
    if (!matchesLeadingChoice(meta.secVerdict, 'PASS|PASS_WITH_ACCEPTED_RISK|FAIL')) {
      errors.push(
        `findings.md の "security-reviewer verdict" を PASS / PASS_WITH_ACCEPTED_RISK / FAIL のいずれかで記入してください。`
      );
    }
  }

  if (verifMd) {
    const vRev = extractMetaField(verifMd, 'Target revision');
    const vHash = extractMetaField(verifMd, 'Frozen tree hash');
    const vAuditor = extractMetaField(verifMd, 'Auditor verdict');

    if (!vRev) {
      errors.push('verification.md の "Target revision" が未記入です。');
    } else if (state?.frozenHead && vRev !== state.frozenHead) {
      errors.push(
        `verification.md の Target revision (${vRev}) が凍結HEAD (${state.frozenHead}) と一致しません。`
      );
    }

    if (!vHash) {
      errors.push('verification.md の "Frozen tree hash" が未記入です。');
    } else if (state?.frozenTreeHash && vHash !== state.frozenTreeHash) {
      errors.push(
        `verification.md の Frozen tree hash (${vHash}) が凍結ハッシュ (${state.frozenTreeHash}) と一致しません。`
      );
    }

    if (!matchesLeadingChoice(vAuditor, 'PASS|FAIL|INCOMPLETE')) {
      errors.push(
        'verification.md の "Auditor verdict" を PASS / FAIL / INCOMPLETE のいずれかで記入してください。'
      );
    }

    const tables = parseMarkdownTables(verifMd);
    const checkTable = tables.find((t) =>
      t.headers.some((h) => h.toLowerCase() === 'command')
    );
    const hasCheckEvidence =
      checkTable &&
      checkTable.rows.some((r) => {
        const cmd = String(r.Command || '').trim();
        const code = String(r['Exit code'] || '').trim();
        const res = String(r['Result / notes'] || '').trim();
        return Boolean(cmd && (code !== '' || res !== ''));
      });
    const skippedSec = extractSection(verifMd, 'Skipped / not run and reason');
    if (!hasCheckEvidence && (!skippedSec || isPlaceholder(skippedSec))) {
      errors.push(
        'verification.md にコマンド実行証跡または未実施理由 (Skipped / not run and reason) が記入されていません。'
      );
    }
  }

  return { ok: errors.length === 0, errors, acIds: prev.acIds };
}

function normalizeSeverity(raw) {
  const s = stripHtmlComments(raw).toUpperCase();
  if (!s) {
    return '';
  }
  if (/^P0\b|^CRITICAL\b/.test(s)) {
    return 'P0';
  }
  if (/^P1\b|^HIGH\b/.test(s)) {
    return 'P1';
  }
  if (/^P2\b|^MEDIUM\b/.test(s)) {
    return 'P2';
  }
  if (/^P3\b|^LOW\b/.test(s)) {
    return 'P3';
  }
  return s;
}

/**
 * findings.md の指摘テーブルから有効な全指摘行を抽出する。
 * Issue ID のプレフィックス（FIND- / SEC- / CR- / QA- 等）を固定せず網羅する。
 * 過去ラウンドのテーブルが残存して同一 Issue ID が重複する場合は、後続行（最新ラウンド）を優先する。
 */
function getFindingRows(findingsMd) {
  const tables = parseMarkdownTables(findingsMd);
  const matched = [];
  const indexById = new Map();
  for (const tbl of tables) {
    const idKey = tbl.headers.find((h) =>
      ['issue id', 'finding id', 'id'].includes(h.toLowerCase())
    );
    const sevKey = tbl.headers.find((h) => h.toLowerCase() === 'severity');
    if (!idKey || !sevKey) {
      continue;
    }
    for (const row of tbl.rows) {
      const rawId = stripHtmlComments(row[idKey] || '');
      const rawSev = stripHtmlComments(row[sevKey] || '');
      const sev = normalizeSeverity(rawSev);
      const id = rawId && !isPlaceholder(rawId) ? rawId.toUpperCase() : '';
      if (!id && !sev) {
        continue;
      }
      const entry = {
        id: id || '(ID未記入)',
        severity: sev,
        status: stripHtmlComments(row.Status || ''),
        row,
      };
      if (id) {
        if (indexById.has(id)) {
          matched[indexById.get(id)] = entry;
        } else {
          indexById.set(id, matched.length);
          matched.push(entry);
        }
      } else {
        matched.push(entry);
      }
    }
  }
  return matched;
}

function normalizeFindingStatus(statusVal) {
  const clean = stripHtmlComments(statusVal).trim().toUpperCase();
  if (!clean) {
    return '';
  }
  const m = clean.match(
    /^(CLOSED|RESOLVED|FIXED|ACCEPTED|WONTFIX|NOT_APPLICABLE|DISMISSED|OPEN)(?=$|[\s(（\[:：,、-])/
  );
  return m ? m[1] : clean;
}

function isFindingOpen(statusVal) {
  const s = normalizeFindingStatus(statusVal);
  if (!s) {
    return true;
  }
  return !['CLOSED', 'RESOLVED', 'FIXED', 'ACCEPTED', 'WONTFIX', 'NOT_APPLICABLE', 'DISMISSED'].includes(s);
}

function isHighSeverityResolved(statusVal) {
  const s = normalizeFindingStatus(statusVal);
  return ['CLOSED', 'RESOLVED', 'FIXED', 'NOT_APPLICABLE', 'DISMISSED'].includes(s);
}

function validateGateE(repoRoot, config, taskDir, state) {
  const prev = validateGateD(repoRoot, config, taskDir, state);
  const errors = [...prev.errors];

  const findingsMd = readTaskFile(taskDir, 'findings.md', errors);
  const verifMd = readTaskFile(taskDir, 'verification.md', errors);
  const accMd = readTaskFile(taskDir, 'acceptance.md', errors);

  if (findingsMd) {
    const meta = parseFindingsVerdicts(findingsMd);
    if (matchesLeadingChoice(meta.codeVerdict, 'FAIL')) {
      errors.push('code-reviewer verdict が FAIL のため Gate E を通過できません。');
    }
    if (matchesLeadingChoice(meta.secVerdict, 'FAIL')) {
      errors.push('security-reviewer verdict が FAIL のため Gate E を通過できません。');
    }

    const findingRows = getFindingRows(findingsMd);
    const acceptedSection = stripHtmlComments(extractSection(findingsMd, 'Accepted risks'));

    for (const { id, severity: sev, status } of findingRows) {
      const open = isFindingOpen(status);

      if ((sev === 'P0' || sev === 'P1') && !isHighSeverityResolved(status)) {
        errors.push(
          `未解決の重大指摘が残っています: ${id} (${sev}, Status=${status || '空'})。P0/P1は修正完了 (CLOSED / RESOLVED / FIXED) が必須です。`
        );
      } else if (sev === 'P2' && open) {
        if (!acceptedSection || !containsIdentifierToken(acceptedSection, id)) {
          errors.push(
            `P2指摘 ${id} が OPEN のままです。修正するか、## Accepted risks にIDと理由・影響・回避策・承認者を記録してください。`
          );
        }
      } else if (sev === 'P2' && normalizeFindingStatus(status) === 'ACCEPTED') {
        if (!acceptedSection || !containsIdentifierToken(acceptedSection, id)) {
          errors.push(
            `P2指摘 ${id} が ACCEPTED ですが、## Accepted risks に理由・承認者の記録がありません。`
          );
        }
      }
    }
  }

  if (verifMd) {
    const vAuditor = extractMetaField(verifMd, 'Auditor verdict');
    if (!matchesLeadingChoice(vAuditor, 'PASS')) {
      errors.push(
        `verification.md の Auditor verdict が PASS ではありません (現在: "${vAuditor || '未記入'}")。`
      );
    }

    // 実行コマンドテーブルの失敗 (Exit code != 0 / Fail > 0 / Result=FAIL) を検出
    const vTables = parseMarkdownTables(verifMd);
    const checkTable = vTables.find((t) =>
      t.headers.some((h) => h.toLowerCase() === 'command')
    );
    if (checkTable) {
      for (const r of checkTable.rows) {
        const checkLabel = stripHtmlComments(r.Check || '(unknown)');
        const cmd = stripHtmlComments(r.Command || '');
        if (!cmd || /^(N\/A|-|なし|NONE)$/i.test(cmd)) {
          continue;
        }
        const exitCodeRaw = stripHtmlComments(r['Exit code'] || '');
        if (exitCodeRaw !== '' && !/^(N\/A|-)$/i.test(exitCodeRaw)) {
          const parsedCode = Number(exitCodeRaw);
          if (!Number.isFinite(parsedCode) || parsedCode !== 0) {
            errors.push(
              `verification.md の検査 "${checkLabel}" が非ゼロ終了コード (Exit code=${exitCodeRaw}) のため Gate E を通過できません。`
            );
          }
        }
        const failCountRaw = stripHtmlComments(r.Fail || '');
        if (failCountRaw !== '' && !/^(N\/A|-)$/i.test(failCountRaw)) {
          const parsedFail = Number(failCountRaw);
          if (Number.isFinite(parsedFail) && parsedFail > 0) {
            errors.push(
              `verification.md の検査 "${checkLabel}" に失敗テスト (Fail=${failCountRaw}) が残っているため Gate E を通過できません。`
            );
          }
        }
        const resNotes = stripHtmlComments(r['Result / notes'] || '');
        if (/^(FAIL|FAILED|ERROR|NG)\b/i.test(resNotes)) {
          errors.push(
            `verification.md の検査 "${checkLabel}" の結果が失敗 (${resNotes}) のため Gate E を通過できません。`
          );
        }
      }
    }

    const acSection = extractSection(verifMd, 'Acceptance criteria traceability');
    const acTables = parseMarkdownTables(acSection);
    const acRows = acTables.flatMap((t) => t.rows);
    for (const acId of prev.acIds) {
      const matchRow = acRows.find((r) => String(r['AC ID'] || '').trim().toUpperCase() === acId);
      if (!matchRow) {
        errors.push(`verification.md の Acceptance criteria traceability に ${acId} が未記載です。`);
      } else {
        const res = stripHtmlComments(matchRow.Result || '').toUpperCase();
        if (!matchesLeadingChoice(res, 'PASS|PASSED|OK|VERIFIED|SUCCESS')) {
          errors.push(
            `verification.md で ${acId} の結果が合格 (PASS) ではありません (Result=${res || '未記入'})。`
          );
        }
      }
    }
  }

  if (accMd) {
    const accRev = extractMetaField(accMd, 'Final revision');
    const accHash = extractMetaField(accMd, 'Frozen tree hash');
    const accVerdict = extractMetaField(accMd, 'Final verdict');

    if (!accRev) {
      errors.push('acceptance.md の "Final revision" が未記入です。');
    } else if (state?.frozenHead && accRev !== state.frozenHead) {
      errors.push(
        `acceptance.md の Final revision (${accRev}) が凍結HEAD (${state.frozenHead}) と一致しません。`
      );
    }

    if (!accHash) {
      errors.push('acceptance.md の "Frozen tree hash" が未記入です。');
    } else if (state?.frozenTreeHash && accHash !== state.frozenTreeHash) {
      errors.push(
        `acceptance.md の Frozen tree hash (${accHash}) が凍結ハッシュ (${state.frozenTreeHash}) と一致しません。`
      );
    }

    if (!matchesLeadingChoice(accVerdict, 'PASS|PASS_WITH_ACCEPTED_RISK')) {
      errors.push(
        `acceptance.md の "Final verdict" が PASS または PASS_WITH_ACCEPTED_RISK ではありません (現在: "${accVerdict || '未記入'}")。`
      );
    }
  }

  return { ok: errors.length === 0, errors, acIds: prev.acIds };
}

function validateGateF(repoRoot, config, taskDir, state) {
  const errors = [];
  if (state?.gates?.E !== 'passed') {
    errors.push('Gate E が未通過のため Gate F 完了条件を満たしていません。');
  }
  if (state?.gates?.F !== 'passed') {
    errors.push('Gate F がまだ完了していません。"node .agents/harness/harness.mjs release" を実行してください。');
  }
  if (!state?.release?.commitSha) {
    errors.push('release.commitSha が記録されていません。');
  }
  if (!state?.release?.pushedAt) {
    errors.push('release.pushedAt (リモートプッシュ完了記録) がありません。');
  }
  const remaining = findReviewDiffFiles(repoRoot, config);
  if (remaining.length > 0) {
    errors.push(`review.diff が削除されず残存しています: ${remaining.join(', ')}`);
  }
  const accMd = readTaskFile(taskDir, 'acceptance.md', errors);
  if (accMd) {
    const gateFSec = extractSection(accMd, 'Gate F: Release & GitHub Delivery');
    if (!gateFSec) {
      errors.push('acceptance.md に Gate F 納品証跡セクションが記載されていません。');
    } else {
      const pushVerified = extractMetaField(gateFSec, 'Remote push verified');
      if (!/^Yes\b/i.test(pushVerified)) {
        errors.push(
          `acceptance.md の Gate F "Remote push verified" が完了状態 (Yes) ではありません (現在: "${pushVerified || '未記入'}")。`
        );
      }
    }
  }

  return { ok: errors.length === 0, errors, acIds: [] };
}

/**
 * 指定ゲートの通過条件を機械的に検証する。
 */
export function validateGate(repoRoot, config, state, gateName) {
  if (!state?.taskId) {
    return {
      ok: false,
      gate: gateName,
      errors: ['アクティブなタスク状態が見つかりません。先に harness.mjs init を実行してください。'],
    };
  }

  const gate = String(gateName || '').trim();
  const normalizedGate = gate.toLowerCase() === 'preflight' ? 'preflight' : gate.toUpperCase();
  const taskDir = getTaskDir(repoRoot, config, state.taskId);

  let result;
  switch (normalizedGate) {
    case 'preflight':
      result = validatePreflight(taskDir, state);
      break;
    case 'A':
      result = validateGateA(taskDir, state);
      break;
    case 'B':
      result = validateGateB(taskDir, state);
      break;
    case 'C':
      result = validateGateC(repoRoot, config, taskDir, state);
      break;
    case 'D':
      result = validateGateD(repoRoot, config, taskDir, state);
      break;
    case 'E':
      result = validateGateE(repoRoot, config, taskDir, state);
      break;
    case 'F':
      result = validateGateF(repoRoot, config, taskDir, state);
      break;
    default:
      return {
        ok: false,
        gate: normalizedGate,
        errors: [`未知のゲート名です: ${gateName} (指定可能: preflight, A, B, C, D, E, F)`],
      };
  }

  return {
    ok: result.ok,
    gate: normalizedGate,
    taskId: state.taskId,
    errors: result.errors,
    acIds: result.acIds || [],
  };
}
