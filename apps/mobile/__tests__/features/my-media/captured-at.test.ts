import { describe, expect, it, jest } from '@jest/globals';
import { pickedCapturedAt } from '@/features/my-media/picker';
jest.mock('expo-image-picker', () => ({}));

describe('picked capture timestamp', () => {
  it('keeps the capture instant with its EXIF offset and excludes GPS', () => {
    expect(
      pickedCapturedAt({
        DateTimeOriginal: '2026:10:05 13:00:00',
        OffsetTimeOriginal: '+05:00',
        GPSLatitude: 1,
      }),
    ).toBe('2026-10-05T08:00:00.000Z');
  });
  it('uses local calendar parts when EXIF has no offset', () => {
    expect(pickedCapturedAt({ DateTimeOriginal: '2026:10:05 13:00:00' })).toBe(
      new Date(2026, 9, 5, 13).toISOString(),
    );
  });
  it('leaves missing or malformed timestamps to the API fallback', () => {
    expect(pickedCapturedAt(null)).toBeNull();
    expect(pickedCapturedAt({ DateTimeOriginal: 'bad' })).toBeNull();
    expect(pickedCapturedAt({ DateTimeOriginal: '2026:02:30 13:00:00' })).toBeNull();
    expect(pickedCapturedAt({ DateTimeOriginal: '2026:10:05 99:00:00' })).toBeNull();
  });
  it('leaves out a time the API refuses: before 2000, or a day or more ahead (D-213)', () => {
    const now = Date.parse('2026-10-05T12:00:00.000Z');
    const at = (DateTimeOriginal: string) =>
      pickedCapturedAt({ DateTimeOriginal, OffsetTimeOriginal: '+00:00' }, now);
    expect(at('1980:01:01 00:00:00')).toBeNull();
    expect(at('1999:12:31 23:59:59')).toBeNull();
    expect(at('2000:01:01 00:00:00')).toBe('2000-01-01T00:00:00.000Z');
    // A camera set to another time zone can be some hours ahead.
    expect(at('2026:10:05 22:00:00')).toBe('2026-10-05T22:00:00.000Z');
    expect(at('2026:10:06 12:00:00')).toBeNull();
  });
});
