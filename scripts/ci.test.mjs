// What .github/workflows may not hold.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const dir = new URL('../.github/workflows/', import.meta.url);

test('every action is pinned to a commit, with its version beside it', () => {
  const loose = [];
  for (const file of readdirSync(dir))
    for (const line of readFileSync(new URL(file, dir), 'utf8').split('\n')) {
      const uses = line.match(/^\s*(?:- )?uses:\s*(.+)$/)?.[1];
      if (uses && !/^[\w./-]+@[0-9a-f]{40} # v\d+(\.\d+)*$/.test(uses))
        loose.push(`${file}: ${uses}`);
    }
  assert.deepEqual(loose, []);
});
