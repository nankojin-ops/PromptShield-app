import {
  loadConfig,
  readActiveTask,
  readStdinJson,
  resolveRepoRoot,
} from '../lib/common.mjs';

function main() {
  const payload = readStdinJson();
  const hint = payload?.workspacePaths?.[0] || payload?.cwd || process.cwd();
  const repoRoot = resolveRepoRoot(hint);
  const config = loadConfig(repoRoot);
  const activeState = readActiveTask(repoRoot, config);

  if (!activeState || activeState.status !== 'IN_PROGRESS') {
    process.stdout.write('{}\n');
    return;
  }

  const msg = [
    `[Quality Harness Active]`,
    `Task ID: ${activeState.taskId}`,
    `Current Gate: ${activeState.currentGate}`,
    `Frozen: ${activeState.frozen}`,
    `Round: ${activeState.round} (Remediation cycles: ${activeState.cycleCount}/${activeState.maxRemediationCycles || 3})`,
    `状態確認: node .agents/harness/harness.mjs status`,
  ].join(' | ');

  process.stdout.write(
    `${JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: msg,
          },
        },
      ],
    })}\n`
  );
}

try {
  main();
} catch {
  process.stdout.write('{}\n');
}
