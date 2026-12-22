// What a check or a readiness row was recorded against, so a later script can tell whether it still
// counts. Commit ids cannot say: a rebase and a folded stack replay the same changes under new ones.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const git = (root, args, input) => {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', input, maxBuffer: 256e6 });
  return r.status === 0 ? r.stdout : null;
};

// One id for everything a commit changes against the merge base with `base`, or null when git cannot
// find one of the two. Two heads that hold the same changes get the same id.
export const patchId = (root, base, commit) => {
  const diff = git(root, ['diff', '--binary', `${base}...${commit}`]);
  if (diff === null) return null;
  const id = git(root, ['patch-id', '--stable'], diff);
  return id === null ? null : id.split(' ')[0] || 'empty';
};

// The content of each file in the working tree, as git's own hash of it, or null for a deleted one.
export const hashFiles = (root, files) => {
  const out = Object.fromEntries(files.map((f) => [f, null]));
  const here = files.filter((f) => existsSync(join(root, f)));
  const ids = here.length
    ? git(root, ['hash-object', '--stdin-paths'], `${here.join('\n')}\n`)?.split('\n')
    : [];
  here.forEach((f, i) => (out[f] = ids?.[i] || null));
  return out;
};

// The files `commit` changes against `base` whose content is not what `recorded` holds.
export const differing = (root, base, commit, recorded) => {
  const names = git(root, ['diff', '--name-only', '--no-renames', `${base}...${commit}`]);
  if (names === null) return null;
  return names
    .split('\n')
    .filter(Boolean)
    .filter((f) => {
      const id = git(root, ['rev-parse', '--verify', '--quiet', `${commit}:${f}`]);
      return !Object.hasOwn(recorded, f) || (id?.trim() ?? null) !== recorded[f];
    });
};
