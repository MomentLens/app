#!/usr/bin/env node
// Downloads the 40 face photos stress.js uploads into loadtest/.photos/, which git ignores. They
// come from WIDER FACE's validation set and hold 1 to 39 faces each, as the worker's detector
// counts them. The set is one 363 MB zip, and face-photos.json holds each photo's place in it, so
// this fetches 5 MB. A photo whose SHA-256 differs from the list is refused.

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const here = fileURLToPath(new URL('.', import.meta.url));
const folder = join(here, '.photos');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function isThere({ name, sha256: want }) {
  try {
    return sha256(await readFile(join(folder, name))) === want;
  } catch {
    return false;
  }
}

async function download(source, { name, offset, size, sha256: want }) {
  const res = await fetch(source, { headers: { Range: `bytes=${offset}-${offset + size - 1}` } });
  if (res.status !== 206) throw new Error(`${name}: the photo host answered ${res.status}`);
  const photo = inflateRawSync(Buffer.from(await res.arrayBuffer()));
  if (sha256(photo) !== want) throw new Error(`${name} is not the photo face-photos.json lists`);
  await writeFile(join(folder, name), photo);
}

export async function ensurePhotos() {
  const { source, photos } = JSON.parse(await readFile(join(here, 'face-photos.json'), 'utf8'));
  await mkdir(folder, { recursive: true });
  const missing = [];
  for (const photo of photos) if (!(await isThere(photo))) missing.push(photo);
  if (missing.length) console.log(`Downloading ${missing.length} face photos`);
  while (missing.length) {
    await Promise.all(missing.splice(0, 8).map((photo) => download(source, photo)));
  }
  return photos.length;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(`${await ensurePhotos()} face photos in ${folder}`);
}
