import { describe, expect, it, jest } from '@jest/globals';

import {
  SAVE_LIMIT,
  SAVE_LIMIT_MESSAGE,
  addToSelection,
  canSaveShare,
  extensionOf,
  keepAvailable,
  photoCountLabel,
  saveSummary,
  selectAllOf,
} from '@/features/download/model';

jest.mock('@/lib/supabase', () => ({ supabase: { auth: {} } }));

// S-28's decisions with no React in them (D-184).

describe('canSaveShare', () => {
  it('gives a Guest and the Admin Save and Share', () => {
    expect(canSaveShare('guest')).toBe(true);
    expect(canSaveShare('admin')).toBe(true);
  });

  it('gives a Photographer neither, because they already hold the originals (spec §4.10)', () => {
    expect(canSaveShare('photographer')).toBe(false);
  });
});

describe('addToSelection', () => {
  it('adds a photo that is not selected, and takes one out that is', () => {
    expect(addToSelection([], 'a')).toEqual({ ids: ['a'], refused: false });
    expect(addToSelection(['a', 'b'], 'c')).toEqual({ ids: ['a', 'b', 'c'], refused: false });
    expect(addToSelection(['a', 'b'], 'a')).toEqual({ ids: ['b'], refused: false });
  });

  it('refuses the photo after the 50th, and keeps the 50 it has (D-184)', () => {
    const full = Array.from({ length: SAVE_LIMIT }, (_, index) => `m${index}`);
    expect(addToSelection(full, 'm50')).toEqual({ ids: full, refused: true });
    expect(SAVE_LIMIT).toBe(50);
    expect(SAVE_LIMIT_MESSAGE).toBe('You can save up to 50 at a time.');
  });

  it('still takes a selected photo out when the selection is full', () => {
    const full = Array.from({ length: SAVE_LIMIT }, (_, index) => `m${index}`);
    expect(addToSelection(full, 'm0')).toEqual({ ids: full.slice(1), refused: false });
  });
});

describe('selectAllOf', () => {
  it('adds what is not selected yet, in order', () => {
    expect(selectAllOf(['b'], ['a', 'b', 'c'])).toEqual(['b', 'a', 'c']);
  });

  it('stops at the cap and adds nothing twice', () => {
    const available = Array.from({ length: 60 }, (_, index) => `m${index}`);
    expect(selectAllOf([], available)).toHaveLength(SAVE_LIMIT);
    expect(selectAllOf(available.slice(0, SAVE_LIMIT), available)).toHaveLength(SAVE_LIMIT);
  });
});

describe('keepAvailable', () => {
  it('drops a selected photo that left the album, and keeps the rest', () => {
    expect(keepAvailable(['a', 'b', 'c'], new Set(['a', 'c']))).toEqual(['a', 'c']);
  });

  it('keeps the selection when everything is still there', () => {
    const ids = ['a', 'b'];
    expect(keepAvailable(ids, new Set(ids))).toBe(ids);
  });
});

describe('extensionOf', () => {
  it('reads the served file’s extension, so the cache file keeps its format', () => {
    expect(extensionOf('https://r2.example.test/m1/public_v2.jpg?sig=abc')).toBe('jpg');
    expect(extensionOf('https://r2.example.test/m1/thumb.webp')).toBe('webp');
    expect(extensionOf('https://r2.example.test/m1/file')).toBe('jpg');
  });
});

describe('photoCountLabel', () => {
  it('says photo for one and photos for any other number', () => {
    expect(photoCountLabel(1)).toBe('1 Photo');
    expect(photoCountLabel(3)).toBe('3 Photos');
    expect(photoCountLabel(0)).toBe('0 Photos');
  });
});

describe('saveSummary', () => {
  it('names the count when every photo was saved, with nothing else to say', () => {
    expect(saveSummary({ status: 'done', saved: 3, skipped: 0, failed: [] })).toEqual({
      title: 'Saved 3 photos to your gallery',
    });
  });

  it('says how many were skipped and how many failed after a partial save (D-148, D-184)', () => {
    const { title, detail } = saveSummary({
      status: 'done',
      saved: 1,
      skipped: 1,
      failed: ['a', 'b'],
    });
    expect(title).toBe('Saved 1 photo to your gallery');
    expect(detail).toContain('1 photo is no longer in the album and was skipped.');
    expect(detail).toContain('2 photos could not be saved.');
  });

  it('says nothing was saved when nothing was', () => {
    expect(saveSummary({ status: 'done', saved: 0, skipped: 0, failed: ['a'] }).title).toMatch(
      /^Nothing saved$/i,
    );
  });
});
