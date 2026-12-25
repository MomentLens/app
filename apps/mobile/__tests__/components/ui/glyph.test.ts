import { expect, it, jest } from '@jest/globals';

import { drawnSize } from '@/components/ui/glyph';

jest.mock('expo-symbols', () => ({ SymbolView: () => null }));

it('takes Android’s text size back out of a glyph, so it always fits its box', () => {
  for (const scale of [0.85, 1, 1.3, 2]) {
    expect(drawnSize(24, scale, 'android') * scale).toBeCloseTo(24);
    // SF Symbols take the size as points and never scale.
    expect(drawnSize(24, scale, 'ios')).toBe(24);
  }
});
