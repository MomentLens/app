import { describe, expect, it, jest } from '@jest/globals';
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import type * as Entries from '@/features/catalog/entries';

// Every route under src/app has a catalog entry, and every entry names a route that exists
// (D-198). A slice that adds a screen adds its entry, or this fails.

jest.mock('react-native-mmkv', () => ({
  createMMKV: () => ({ getString: () => undefined, set: () => undefined, remove: () => undefined }),
}));

const APP = join(__dirname, '../../../src/app');

function routes(): string[] {
  return readdirSync(APP, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile() && /\.tsx?$/.test(d.name))
    .map((d) => relative(APP, join(d.parentPath, d.name)).replace(/\.tsx?$/, ''))
    .map((route) => route.split('\\').join('/'));
}

function entries(): typeof Entries {
  let module: typeof Entries | undefined;
  jest.isolateModules(() => {
    module = jest.requireActual('@/features/catalog/entries');
  });
  return module!;
}

describe('the screen catalog', () => {
  it('has an entry for every route', () => {
    const { CATALOG_ENTRIES, isCatalogued } = entries();
    const catalogued = new Set(CATALOG_ENTRIES.map((entry) => entry.route));
    const missing = routes().filter((route) => isCatalogued(route) && !catalogued.has(route));
    expect(missing).toEqual([]);
  });

  it('names only routes that exist', () => {
    const { CATALOG_ENTRIES } = entries();
    const existing = new Set(routes());
    expect(CATALOG_ENTRIES.filter((entry) => !existing.has(entry.route))).toEqual([]);
  });

  it('gives every entry a unique name and at least one state', () => {
    const { CATALOG_ENTRIES } = entries();
    const names = CATALOG_ENTRIES.map((entry) => entry.screen);
    expect(new Set(names).size).toBe(names.length);
    expect(CATALOG_ENTRIES.filter((entry) => entry.states.length === 0)).toEqual([]);
  });

  // The check itself: a route with no entry is found.
  it('notices a route without an entry', () => {
    const { CATALOG_ENTRIES, isCatalogued } = entries();
    const catalogued = new Set(CATALOG_ENTRIES.map((entry) => entry.route));
    const extra = '(app)/brand-new-screen';
    expect(isCatalogued(extra) && !catalogued.has(extra)).toBe(true);
    expect(isCatalogued('(app)/event/[id]/_layout')).toBe(false);
  });
});
