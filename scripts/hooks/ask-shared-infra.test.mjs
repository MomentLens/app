// The hook asks before each force-push spelling and a VM start, and lets the commands root
// AGENTS.md frees from the ask straight through (S-32a's negative tests, D-197).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { reason } from './ask-shared-infra.mjs';

const asks = [
  'git push --force',
  'git push -f origin feat/s-32a',
  'git push -uf origin feat/x',
  'git push --force-with-lease',
  'git push --force-with-lease=feat/x:abc123 origin feat/x',
  'git push origin +feat/s-32a',
  'git push origin +HEAD:feat/x',
  'git push --mirror backup',
  'git push origin main --force',
  'git -C ../MomentLens-s-12 push --force',
  'cd worktree && git push -f',
  'git fetch && git rebase origin/main; git push --force-with-lease',
  'bash -c "git push --force"',
  '/usr/bin/git push -f',
  'az vm start -g momentlens -n dubai',
  'az vm start --ids /subscriptions/x/resourceGroups/y/providers/Microsoft.Compute/virtualMachines/z',
  'az vm restart -g momentlens -n dubai',
  'az --subscription momentlens vm start -g momentlens -n dubai',
  'az rest --method post --url https://management.azure.com/subscriptions/x/resourceGroups/y/providers/Microsoft.Compute/virtualMachines/dubai/start?api-version=2024-07-01',
  'Start-AzVM -ResourceGroupName momentlens -Name dubai',
  'node scripts/server.mjs up',
  'cd /repo && node ./scripts/server.mjs up',
];

const passes = [
  'git push',
  'git push -u origin feat/s-32a',
  'git push --follow-tags origin main',
  'git push origin --delete old-branch',
  'git commit -m "fix: stop the push"',
  'git fetch --force',
  'ssh momentlens "sudo journalctl -u momentlens-api -n 100 --no-pager"',
  "ssh momentlens 'sudo bash /srv/momentlens/scripts/deploy.sh'",
  'ssh -N -L 15432:127.0.0.1:5432 momentlens',
  'pnpm exec supabase db push --db-url "postgresql://postgres@127.0.0.1:15432/postgres"',
  'gh pr merge 235 --rebase --admin',
  'az vm show -g momentlens -n dubai',
  'az vm deallocate -g momentlens -n dubai',
  'rm -f build.log',
  'node scripts/server.mjs status',
  'node scripts/server.mjs down',
  'node scripts/server.mjs deploy feat/s-12',
  'node bench/server.mjs',
  '',
];

for (const command of asks)
  test(`asks before: ${command}`, () => assert.notEqual(reason(command), null));
for (const command of passes)
  test(`lets through: ${command || '(empty)'}`, () => assert.equal(reason(command), null));

// The script as Claude Code runs it: JSON on stdin, the decision on stdout.
const script = fileURLToPath(new URL('./ask-shared-infra.mjs', import.meta.url));
const runHook = (input) => spawnSync(process.execPath, [script], { input, encoding: 'utf8' });

test('prints an ask decision for a force push and exits 0', () => {
  const r = runHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push -f' } }));
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, 'PreToolUse');
  assert.equal(out.permissionDecision, 'ask');
  assert.match(out.permissionDecisionReason, /force push/);
});

test('prints nothing for a plain push', () => {
  const r = runHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push' } }));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('asks when it cannot read its input', () => {
  const r = runHook('not json');
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'ask');
});
