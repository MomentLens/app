import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe } from '@jest/globals';

import { createPhotoSpace } from '../../src/lib/files';
import type { PhotoSpace } from '../../src/lib/files';

type Folder = 'incoming' | 'waiting' | 'kept';

export const TEST_FILES = {
  url: 'https://api.example.com/files',
  secret: 'test-secret-test-secret-test-secret',
};
const BOOT = 'this-boot';

// The photo space exists on the server only, and Windows cannot flush a folder.
export const describeDisk = process.platform === 'win32' ? describe.skip : describe;

// A photo space in a temporary folder, laid out as scripts/provision.sh lays it out.
export class TestSpace {
  readonly dir = mkdtempSync(join(tmpdir(), 'photo-space-'));
  readonly space: PhotoSpace;

  constructor() {
    this.space = createPhotoSpace({ ...TEST_FILES, dir: this.dir }, BOOT);
    this.reset();
  }

  // Empties every folder, with a copier that takes new files.
  reset(): void {
    for (const name of ['incoming', 'waiting', 'kept', 'notes', 'status', 'temp']) {
      rmSync(join(this.dir, name), { recursive: true, force: true });
      mkdirSync(join(this.dir, name));
    }
    this.status({});
  }

  status(changes: { boot?: string; at?: number; accepting?: unknown; held?: boolean }): void {
    const at = Number(process.hrtime.bigint()) / 1e9;
    this.rawStatus(JSON.stringify({ boot: BOOT, at, accepting: true, ...changes }));
  }

  rawStatus(text: string): void {
    writeFileSync(join(this.dir, 'status', 'copier.json'), text);
  }

  path(folder: Folder, key: string): string {
    return join(this.dir, folder, key);
  }

  put(folder: Folder, key: string, body: string): void {
    mkdirSync(dirname(this.path(folder, key)), { recursive: true });
    writeFileSync(this.path(folder, key), body);
  }

  read(folder: Folder, key: string): string | null {
    try {
      return readFileSync(this.path(folder, key), 'utf8');
    } catch {
      return null;
    }
  }

  // The names directly in a folder: one for each photo.
  photos(folder: Folder): string[] {
    return readdirSync(join(this.dir, folder));
  }

  remove(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
