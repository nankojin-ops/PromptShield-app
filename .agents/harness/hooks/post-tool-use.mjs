import {
  appendAuditLog,
  loadConfig,
  readActiveTask,
  readStdinJson,
  resolveRepoRoot,
} from '../lib/common.mjs';
import {
  extractCommandLine,
  extractToolTargetPath,
  redactSecrets,
} from '../lib/policy.mjs';

function main() {
  const payload = readStdinJson();
  const hint = payload?.workspacePaths?.[0] || payload?.cwd || process.cwd();
  const repoRoot = resolveRepoRoot(hint);
  const config = loadConfig(repoRoot);
  const activeState = readActiveTask(repoRoot, config);

  if (activeState?.taskId) {
    const toolName = payload?.toolCall?.name || payload?.tool_name || '';
    const toolArgs = payload?.toolCall?.args || payload?.tool_input || {};
    const targetPath = extractToolTargetPath(toolArgs);
    const commandLine = extractCommandLine(toolArgs);
    const summaryRaw = targetPath || commandLine || '';
    const summary = redactSecrets(summaryRaw).slice(0, 300);

    appendAuditLog(repoRoot, config, activeState.taskId, {
      event: 'post-tool-use',
      stepIdx: payload?.stepIdx ?? null,
      toolName,
      summary,
      ok: !payload?.error,
      error: payload?.error ? redactSecrets(String(payload.error)).slice(0, 300) : null,
      currentGate: activeState.currentGate,
      frozen: Boolean(activeState.frozen),
    });
  }

  process.stdout.write('{}\n');
}

try {
  main();
} catch {
  process.stdout.write('{}\n');
}
