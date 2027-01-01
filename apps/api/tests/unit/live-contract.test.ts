import { describe, expect, it } from '@jest/globals';

import { LIVE_CLOSE, LiveMessage } from '@momentlens/shared-types';

describe('LiveMessage (D-223)', () => {
  it.each([
    { type: 'changes', changeNumber: 1, longestWaitMs: 0 },
    { type: 'changes', changeNumber: 1, longestWaitMs: 3000 },
    { type: 'event' },
    { type: 'catch_up' },
  ])('accepts %j', (message) => {
    expect(LiveMessage.parse(message)).toEqual(message);
  });

  it.each([
    ['a photo id', { type: 'changes', changeNumber: 1, longestWaitMs: 0, mediaId: 'x' }],
    ['an uploader', { type: 'changes', changeNumber: 1, longestWaitMs: 0, uploaderId: 'x' }],
    ['an event id', { type: 'event', eventId: 'x' }],
    ['a user id', { type: 'catch_up', userId: 'x' }],
  ])('refuses %s, because a message says only that something changed', (_, message) => {
    expect(LiveMessage.safeParse(message).success).toBe(false);
  });

  it.each([
    { type: 'changes' },
    // 0 means no change yet, so no message can carry it.
    { type: 'changes', changeNumber: 0, longestWaitMs: 0 },
    { type: 'changes', changeNumber: 1.5, longestWaitMs: 0 },
    { type: 'changes', changeNumber: '1', longestWaitMs: 0 },
    // An API from before D-227. The app takes it as `catch_up`.
    { type: 'changes', changeNumber: 1 },
    { type: 'changes', changeNumber: 1, longestWaitMs: -1 },
    { type: 'changes', changeNumber: 1, longestWaitMs: 0.5 },
    { type: 'membership' },
    {},
  ])('refuses %j', (message) => {
    expect(LiveMessage.safeParse(message).success).toBe(false);
  });
});

describe('LIVE_CLOSE', () => {
  it('gives each reason its own code, in the range the protocol leaves to applications', () => {
    const codes = Object.values(LIVE_CLOSE);
    expect(new Set(codes).size).toBe(codes.length);
    for (const code of codes) {
      expect(code).toBeGreaterThanOrEqual(4000);
      expect(code).toBeLessThanOrEqual(4999);
    }
  });
});
