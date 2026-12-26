import { z } from 'zod';

// Invisible, format, zero-width, and whitespace code points that render no visible glyph on their
// own. A string made only of these passes String.prototype.trim() in JavaScript (for example
// U+200B zero-width space or U+3164 Hangul filler) yet leaves a blank name in the UI (D-213).
// Emoji sequences such as family ZWJ or variation selectors combine these with visible code points,
// so skipping invisible code points still leaves visible ones for real emoji.
function isInvisibleCodePoint(cp: number): boolean {
  return (
    cp <= 0x0020 ||
    (cp >= 0x007f && cp <= 0x00a0) ||
    cp === 0x00ad ||
    cp === 0x034f ||
    cp === 0x061c ||
    cp === 0x115f ||
    cp === 0x1160 ||
    cp === 0x1680 ||
    cp === 0x17b4 ||
    cp === 0x17b5 ||
    (cp >= 0x180b && cp <= 0x180e) ||
    (cp >= 0x2000 && cp <= 0x200f) ||
    (cp >= 0x2028 && cp <= 0x202f) ||
    (cp >= 0x205f && cp <= 0x206f) ||
    cp === 0x3000 ||
    cp === 0x3164 ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff ||
    cp === 0xffa0 ||
    (cp >= 0xfff0 && cp <= 0xffff) ||
    (cp >= 0xe0000 && cp <= 0xe01ef)
  );
}

/** Returns true when `text` contains a NUL byte (`\u0000`), which Postgres rejects in `text`. */
export function hasNul(text: string): boolean {
  return text.includes('\u0000');
}

/**
 * Returns true when `text` contains an unpaired UTF-16 surrogate (half an emoji), which Postgres
 * rejects as invalid UTF-8 (D-213). Written without `String.prototype.isWellFormed` so it runs on
 * every Hermes and V8 build alike.
 */
export function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Returns true when `text` contains a disallowed control character. */
export function hasDisallowedControl(text: string, allowNewlines = false): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit <= 0x1f) {
      if (allowNewlines && (unit === 0x09 || unit === 0x0a || unit === 0x0d)) {
        continue;
      }
      return true;
    }
    if (unit >= 0x7f && unit <= 0x9f) {
      return true;
    }
  }
  return false;
}

/** Returns true when `text` contains at least one visible (non-whitespace, non-format) character. */
export function hasVisibleCharacters(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && !isInvisibleCodePoint(cp)) {
      return true;
    }
  }
  return false;
}

export interface SafeTextOptions {
  allowNewlines?: boolean;
  /** When true (default), any non-empty trimmed string must contain at least one visible character. */
  requireVisibleWhenNonEmpty?: boolean;
}

/**
 * Shared text contract for names, descriptions, and search inputs (D-213).
 *
 * - Trims with `String.prototype.trim`, matching Postgres `public.trim_whitespace`.
 * - Rejects NUL bytes, lone UTF-16 surrogates, and disallowed control characters before Postgres
 *   or a response parser ever sees them.
 * - Rejects invisible-only strings (such as zero-width spaces) when non-empty.
 * - Counts code points via `Array.from(text).length`, matching Postgres `char_length`.
 */
export function safeText(min: number, max: number, options: SafeTextOptions = {}) {
  const allowNewlines = options.allowNewlines ?? false;
  const requireVisibleWhenNonEmpty = options.requireVisibleWhenNonEmpty ?? true;
  return z
    .string()
    .trim()
    .min(min)
    .refine((text) => !hasNul(text), {
      message: 'Text must not contain NUL characters',
    })
    .refine((text) => !hasLoneSurrogate(text), {
      message: 'Text must not contain unpaired UTF-16 surrogates',
    })
    .refine((text) => !hasDisallowedControl(text, allowNewlines), {
      message: 'Text must not contain control characters',
    })
    .refine(
      (text) => !requireVisibleWhenNonEmpty || text.length === 0 || hasVisibleCharacters(text),
      {
        message: 'Text must contain at least one visible character',
      },
    )
    .refine((text) => Array.from(text).length <= max, {
      message: `Too big: expected at most ${max} characters`,
    });
}

/**
 * Text read back from the database, for responses only: trimmed and within its length, which the
 * tables' own CHECK constraints guarantee for every stored row.
 *
 * `safeText`'s other rules belong to the request that writes the text, and to the sign-up trigger
 * for a person's name. A response that applied them again would fail whole, such as an event's
 * album, because of one row stored before those rules existed (D-213).
 */
function storedText(min: number, max: number) {
  return z
    .string()
    .trim()
    .min(min)
    .refine((text) => Array.from(text).length <= max, {
      message: `Too big: expected at most ${max} characters`,
    });
}

/** The stored name of a person, an event, a venue or a sub-event. */
export const StoredName = storedText(1, 80);
export type StoredName = z.infer<typeof StoredName>;

/** The stored description of an event or a sub-event. */
export const StoredDescription = storedText(0, 500);
export type StoredDescription = z.infer<typeof StoredDescription>;
