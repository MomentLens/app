// Where setup.mjs keeps the bench accounts and events for one server, and how the run scripts read
// it. The file holds the accounts' password, so git ignores bench/.state/ and nothing prints it.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const bench = dirname(dirname(fileURLToPath(import.meta.url)));

export const statePath = (baseUrl) =>
  join(bench, '.state', `${new URL(baseUrl).host.replace(':', '_')}.json`);

export function readState(baseUrl) {
  try {
    return JSON.parse(readFileSync(statePath(baseUrl), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT')
      throw new Error(
        `No bench state for ${new URL(baseUrl).host}. Run node bench/setup.mjs first.`,
      );
    throw error;
  }
}
