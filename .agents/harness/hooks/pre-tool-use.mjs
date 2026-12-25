import {
  appendAuditLog,
  loadConfig,
  readActiveTask,
  readStdinJson,
  resolveRepoRoot,
} from '../lib/common.mjs';
import { evaluatePreToolUse, redactSecrets } from '../lib/policy.mjs';

function main() {
  const payload = readStdinJson();
  const hint = payload?.workspacePaths?.[0] || payload?.cwd || process.cwd();
  const repoRoot = resolveRepoRoot(hint);
  const config = loadConfig(repoRoot);
  const activeState = readActiveTask(repoRoot, config);

  const toolName = payload?.toolCall?.name || payload?.tool_name || '';
  const toolArgs = payload?.toolCall?.args || payload?.tool_input || {};

  const decision = evaluatePreToolUse({
    toolName,
    toolArgs,
    repoRoot,
    config,
    activeState,
  });

  if (activeState?.taskId && decision.decision !== 'allow') {
    appendAuditLog(repoRoot, config, activeState.taskId, {
      event: 'pre-tool-use-guard',
      toolName,
      decision: decision.decision,
      reason: redactSecrets(decision.reason || ''),
    });
  }

  process.stdout.write(`${JSON.stringify(decision)}\n`);
}

try {
  main();
} catch (err) {
  const detail = err instanceof Error ? err.message : String(err || 'unknown error');
  process.stdout.write(
    `${JSON.stringify({
      decision: 'force_ask',
      reason: `PreToolUse ガードの評価中に内部エラーが発生したため安全側としてユーザー確認を要求します: ${detail}`,
    })}\n`
  );
}
