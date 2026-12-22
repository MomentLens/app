// A Claude Code PreToolUse hook that asks before the two shared-infrastructure commands root
// AGENTS.md needs a yes for: starting the dev server's VM and any force push (D-195, D-197).
// Every other command, `git push`, `ssh momentlens`, `supabase db push` and `gh pr merge` among
// them, passes untouched. .claude/settings.json runs it before each Bash or PowerShell call.
//
// Claude Code sends the call as JSON on stdin, with the command at tool_input.command. To ask, the
// hook prints hookSpecificOutput with permissionDecision "ask" and exits 0; to pass, it prints
// nothing (code.claude.com/docs/en/hooks, read 2026-12-07). Codex has no such hook, so the rule
// in AGENTS.md still binds every tool.
//
// It errs towards asking. Quotes are dropped before matching, so `bash -c "git push -f"` asks, and
// so does `echo "git push -f"`. An unreadable input asks too.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// One shell command per segment: split on the operators that chain or nest commands.
const segments = (command) =>
  command
    .replace(/["'\\]/g, ' ')
    .split(/&&|\|\||[;|&\n()`{}]|\$\(/)
    .map((s) => s.trim().split(/\s+/).filter(Boolean))
    .filter((t) => t.length);

const isForceFlag = (t) =>
  t === '--force' ||
  t.startsWith('--force-with-lease') ||
  t === '--mirror' ||
  // A cluster of short flags with f in it: -f, -uf, -fu.
  /^-[a-zA-Z]*f[a-zA-Z]*$/.test(t) ||
  // A refspec with a leading +, which forces that one ref: +main, +HEAD:feat/x.
  /^\+[^\s+]/.test(t);

const forcePush = (tokens) => {
  const git = tokens.findIndex((t) => /(^|[\\/])git(\.exe)?$/i.test(t));
  if (git === -1) return false;
  const push = tokens.indexOf('push', git + 1);
  return push !== -1 && tokens.slice(push + 1).some(isForceFlag);
};

const vmStart = (tokens) => {
  const lower = tokens.map((t) => t.toLowerCase());
  // Azure PowerShell, which the Windows machines may have.
  if (lower.some((t) => t === 'start-azvm' || t === 'restart-azvm')) return true;
  // scripts/server.mjs up starts it too.
  const server = lower.findIndex((t) => /(^|\/)server\.mjs$/.test(t));
  if (server !== -1 && lower.slice(server + 1).includes('up')) return true;
  const az = lower.findIndex((t) => /(^|[\\/])az(\.cmd|\.exe)?$/.test(t));
  if (az === -1) return false;
  const rest = lower.slice(az + 1);
  // az takes global flags before the group too: az --subscription x vm start.
  const group = rest.find((t) => t === 'vm' || t === 'rest');
  if (group === 'vm' && (rest.includes('start') || rest.includes('restart'))) return true;
  // The same through the REST API: az rest --method post --url .../virtualMachines/<vm>/start
  return group === 'rest' && rest.some((t) => /virtualmachines\/[^/]+\/(re)?start\b/.test(t));
};

// The reason to ask, or null to let the command through.
export function reason(command) {
  for (const tokens of segments(String(command ?? ''))) {
    if (forcePush(tokens))
      return 'A force push rewrites a shared branch. Root AGENTS.md needs a yes for each one.';
    if (vmStart(tokens))
      return 'Starting the dev server VM spends Azure credits. Root AGENTS.md needs a yes each time.';
  }
  return null;
}

const ask = (why) =>
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: why,
      },
    }),
  );

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    ask('The shared-infrastructure hook could not read this call, so it asks.');
    process.exit(0);
  }
  const why = reason(input?.tool_input?.command);
  if (why) ask(why);
}
