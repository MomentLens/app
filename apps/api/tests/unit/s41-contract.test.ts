import { describe, expect, it } from '@jest/globals';

import {
  AddBlurRegionRequest,
  BlurRect,
  BlurRegion,
  CapturedAt,
  DISPLAY_MAX_EDGE_PX,
  ErrorCode,
  EventDescription,
  EventName,
  FullName,
  hasDisallowedControl,
  hasLoneSurrogate,
  hasNul,
  hasVisibleCharacters,
  JoinEventResponse,
  ListAttendeesRequest,
  ListBlurRegionsRequest,
  ListBlurRegionsResponse,
  ListEventsRequest,
  ListEventsResponse,
  ListPeopleRequest,
  ListPeopleResponse,
  ListUploadersRequest,
  ListUploadersResponse,
  MAX_AUX_UPLOAD_BYTES,
  MAX_BLUR_REGIONS_PAGE,
  MAX_CAPTURED_AT_FUTURE_MS,
  MAX_EVENTS_PAGE,
  MAX_FILTER_LIST_PAGE,
  MAX_PHOTO_BYTES,
  MAX_THUMB_BYTES,
  MediaImageSize,
  MIN_BLUR_FRACTION,
  MIN_CAPTURED_AT_ISO,
  PreflightUploadRequest,
  SetEventCoverResponse,
  StoredDescription,
  StoredName,
  THUMBNAIL_MAX_EDGE_PX,
} from '@momentlens/shared-types';

import { ApiError } from '../../src/middleware/errors';

const UUID = '11111111-1111-4111-8111-111111111111';
const HASH = 'a'.repeat(64);
const NOW = '2026-12-26T15:00:00.000Z';

describe('S-41 shared-types contracts (D-213)', () => {
  describe('safeText helpers and text schemas', () => {
    it('rejects NUL, lone UTF-16 surrogates, control chars, and invisible-only strings', () => {
      const loneHigh = String.fromCharCode(0xd83d);
      const loneLow = String.fromCharCode(0xde00);

      expect(hasNul('a\u0000b')).toBe(true);
      expect(hasLoneSurrogate(`hi ${loneHigh}`)).toBe(true);
      expect(hasLoneSurrogate(`${loneLow} hi`)).toBe(true);
      expect(hasLoneSurrogate('👨‍👩‍👧')).toBe(false);
      expect(hasDisallowedControl('a\nb', false)).toBe(true);
      expect(hasDisallowedControl('a\nb', true)).toBe(false);
      expect(hasDisallowedControl('a\u0007b', true)).toBe(true);
      expect(hasVisibleCharacters('\u200B\u200D\uFEFF')).toBe(false);
      expect(hasVisibleCharacters('👨‍👩‍👧')).toBe(true);

      for (const bad of [
        'Mehndi\u0000Night',
        `Half ${loneHigh}`,
        `Half ${loneLow}`,
        'Line\nBreak',
        'Control\u001bChar',
        '\u200B',
        '\u3164',
        '\u200B \u200D',
      ]) {
        expect(EventName.safeParse(bad).success).toBe(false);
        expect(FullName.safeParse(bad).success).toBe(false);
      }

      // Real names, Urdu/Arabic script, and multi-codepoint emoji pass.
      expect(EventName.parse('  Zoya & Hamza Mehndi 👨‍👩‍👧  ')).toBe('Zoya & Hamza Mehndi 👨‍👩‍👧');
      expect(FullName.parse('عائشہ')).toBe('عائشہ');

      // Descriptions allow newlines and empty strings, but reject NUL, lone surrogates, and invisible-only.
      expect(EventDescription.parse('')).toBe('');
      expect(EventDescription.parse('Line 1\nLine 2')).toBe('Line 1\nLine 2');
      expect(EventDescription.safeParse('a\u0000b').success).toBe(false);
      expect(EventDescription.safeParse(`bad ${loneHigh}`).success).toBe(false);
      expect(EventDescription.safeParse('\u200B').success).toBe(false);

      // Search allows empty string and normal text, rejects NUL, lone surrogates, and control chars.
      expect(ListAttendeesRequest.parse({ search: '' }).search).toBe('');
      expect(ListAttendeesRequest.safeParse({ search: 'a\u0000b' }).success).toBe(false);
      expect(ListAttendeesRequest.safeParse({ search: loneHigh }).success).toBe(false);
      expect(ListAttendeesRequest.safeParse({ search: 'a\u0007b' }).success).toBe(false);
    });

    it('reads back every name and description the tables accept, by the tables own rule', () => {
      // Rows like these were stored before S-41's rules for new text.
      for (const old of ['Line\nBreak', 'Control\u001bChar', '\u200B', '\u3164']) {
        expect(FullName.safeParse(old).success).toBe(false);
        expect(StoredName.safeParse(old).success).toBe(true);
        expect(StoredDescription.safeParse(old).success).toBe(true);
      }
      for (const impossible of ['', '   ', 'a'.repeat(81)])
        expect(StoredName.safeParse(impossible).success).toBe(false);
      expect(StoredDescription.safeParse('a'.repeat(501)).success).toBe(false);
    });
  });

  describe('MIN_BLUR_FRACTION (amending D-170)', () => {
    it('accepts 0.01 x 0.01 and refuses smaller width or height on requests while keeping reads open', () => {
      expect(MIN_BLUR_FRACTION).toBe(0.01);
      expect(BlurRect.safeParse({ x: 0.1, y: 0.1, width: 0.01, height: 0.01 }).success).toBe(true);
      expect(BlurRect.safeParse({ x: 0.1, y: 0.1, width: 0.0099, height: 0.01 }).success).toBe(
        false,
      );
      expect(BlurRect.safeParse({ x: 0.1, y: 0.1, width: 0.01, height: 0.0099 }).success).toBe(
        false,
      );
      expect(
        AddBlurRegionRequest.safeParse({ id: UUID, x: 0, y: 0, width: 0.001, height: 0.5 }).success,
      ).toBe(false);
      // Stored pre-S-41 rows remain parseable on read.
      expect(
        BlurRegion.safeParse({
          id: UUID,
          x: 0.1,
          y: 0.1,
          width: 0.001,
          height: 0.001,
          drawnBy: { userId: UUID, fullName: 'Guest' },
          createdAt: NOW,
        }).success,
      ).toBe(true);
    });
  });

  describe('error codes, byte caps, display sizes, and capture-time bounds', () => {
    it('maps consent_required, file_too_large, and rate_limited to 403, 422, and 429', () => {
      expect(ErrorCode.parse('consent_required')).toBe('consent_required');
      expect(ErrorCode.parse('file_too_large')).toBe('file_too_large');
      expect(ErrorCode.parse('rate_limited')).toBe('rate_limited');
      expect(new ApiError('consent_required', 'missing consent').status).toBe(403);
      expect(new ApiError('file_too_large', 'too large').status).toBe(422);
      expect(new ApiError('rate_limited', 'slow down').status).toBe(429);
    });

    it('exports upload byte caps and 600 px / 2048 px display image sizes', () => {
      expect(MAX_PHOTO_BYTES).toBe(40 * 1024 * 1024);
      expect(MAX_THUMB_BYTES).toBe(1 * 1024 * 1024);
      expect(MAX_AUX_UPLOAD_BYTES).toBe(10 * 1024 * 1024);
      expect(THUMBNAIL_MAX_EDGE_PX).toBe(600);
      expect(DISPLAY_MAX_EDGE_PX).toBe(2048);
      expect(MediaImageSize.parse('thumbnail')).toBe('thumbnail');
      expect(MediaImageSize.parse('display')).toBe('display');
      expect(MediaImageSize.parse('full')).toBe('full');
    });

    it('rejects impossible capture times (year 0, 1999, 9999) and accepts valid ones', () => {
      expect(MIN_CAPTURED_AT_ISO).toBe('2000-01-01T00:00:00.000Z');
      expect(MAX_CAPTURED_AT_FUTURE_MS).toBe(24 * 60 * 60 * 1000);
      expect(CapturedAt.safeParse('2000-01-01T00:00:00.000Z').success).toBe(true);
      expect(CapturedAt.safeParse(NOW).success).toBe(true);
      expect(CapturedAt.safeParse('0000-01-01T00:00:00.000Z').success).toBe(false);
      expect(CapturedAt.safeParse('1999-12-31T23:59:59.999Z').success).toBe(false);
      expect(CapturedAt.safeParse('9999-12-31T23:59:59.999Z').success).toBe(false);
      expect(
        PreflightUploadRequest.safeParse({
          contentHash: HASH,
          subEventId: UUID,
          capturedAt: '9999-12-31T23:59:59.999Z',
        }).success,
      ).toBe(false);
    });
  });

  describe('paginated list contracts, join event summary, and cover status', () => {
    it('accepts cursor requests and optional nextCursor responses on all four lists', () => {
      expect(MAX_EVENTS_PAGE).toBe(50);
      expect(MAX_FILTER_LIST_PAGE).toBe(500);
      expect(MAX_BLUR_REGIONS_PAGE).toBe(50);

      for (const schema of [
        ListEventsRequest,
        ListUploadersRequest,
        ListPeopleRequest,
        ListBlurRegionsRequest,
      ]) {
        expect(schema.parse({})).toEqual({});
        expect(schema.parse({ cursor: 'abc' })).toEqual({ cursor: 'abc' });
        expect(schema.safeParse({ cursor: '' }).success).toBe(false);
        expect(schema.safeParse({ extra: 'nope' }).success).toBe(false);
      }

      expect(ListEventsResponse.parse({ events: [], joinRequests: [], nextCursor: null })).toEqual({
        events: [],
        joinRequests: [],
        nextCursor: null,
      });
      expect(ListUploadersResponse.parse({ uploaders: [], nextCursor: 'tok' })).toEqual({
        uploaders: [],
        nextCursor: 'tok',
      });
      expect(ListPeopleResponse.parse({ people: [], nextCursor: null })).toEqual({
        people: [],
        nextCursor: null,
      });
      expect(ListBlurRegionsResponse.parse({ regions: [], nextCursor: 'tok' })).toEqual({
        regions: [],
        nextCursor: 'tok',
      });
    });

    it('supports event summary on JoinEventResponse and coverStatus on SetEventCoverResponse', () => {
      expect(
        JoinEventResponse.parse({
          membership: { role: 'guest', status: 'pending' },
          event: null,
        }),
      ).toEqual({
        membership: { role: 'guest', status: 'pending' },
        event: null,
      });
      expect(
        JoinEventResponse.parse({
          membership: { role: 'guest', status: 'active' },
          event: {
            id: UUID,
            name: 'Zoya Wedding',
            type: 'wedding',
            role: 'guest',
            cover: null,
            startsAt: NOW,
            endsAt: NOW,
            archivedAt: null,
            albumOpen: true,
            deletedAt: null,
          },
        }).event?.name,
      ).toBe('Zoya Wedding');
      expect(
        SetEventCoverResponse.parse({
          cover: { url: 'https://r2.test/cover.jpg', cacheKey: 'events/1/cover.jpg' },
          coverStatus: 'processing',
        }).coverStatus,
      ).toBe('processing');
    });
  });
});
