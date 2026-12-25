import { File, Paths } from 'expo-file-system';

// Files of one account that pass through the shared cache folder. Each is deleted when its save,
// share or move ends, and a kill in between leaves it there.
export const TEMPORARY = {
  download: 'download-',
  move: 'move-',
  venueQr: 'venue-check-in-',
} as const;
const PREFIXES = Object.values(TEMPORARY);

// What a logout runs, so the next account on the phone finds no photo or venue code of the last.
export function clearTemporaryFiles(): void {
  try {
    for (const entry of Paths.cache.list()) {
      if (!(entry instanceof File) || !PREFIXES.some((prefix) => entry.name.startsWith(prefix)))
        continue;
      try {
        entry.delete();
      } catch {
        // One file that cannot be deleted must not keep the others.
      }
    }
  } catch {
    // An unreadable cache folder never blocks a logout.
  }
}
