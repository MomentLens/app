import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockValues = new Map<string, string | boolean>();
const mockListeners = new Set<(key: string) => void>();

jest.mock('react-native-mmkv', () => ({
  createMMKV: () => ({
    getBoolean: (key: string) => {
      const value = mockValues.get(key);
      return typeof value === 'boolean' ? value : undefined;
    },
    getString: (key: string) => {
      const value = mockValues.get(key);
      return typeof value === 'string' ? value : undefined;
    },
    set: (key: string, value: string | boolean) => {
      mockValues.set(key, value);
      for (const listener of mockListeners) listener(key);
    },
    addOnValueChangedListener: (listener: (key: string) => void) => {
      mockListeners.add(listener);
      return {
        remove: () => {
          mockListeners.delete(listener);
        },
      };
    },
  }),
}));

describe('device preferences (S-29)', () => {
  beforeEach(() => {
    mockValues.clear();
    mockListeners.clear();
  });

  function loadPrefs() {
    let mod: typeof import('@/features/settings/device-preferences');
    jest.isolateModules(() => {
      mod = jest.requireActual('@/features/settings/device-preferences');
    });
    return mod!;
  }

  it('defaults uploadOverMobileData to true and writes changes to MMKV', () => {
    const prefs = loadPrefs();
    expect(prefs.getUploadOverMobileData()).toBe(true);
    prefs.setUploadOverMobileData(false);
    expect(mockValues.get('uploadOverMobileData')).toBe(false);
    expect(prefs.getUploadOverMobileData()).toBe(false);
    prefs.setUploadOverMobileData(true);
    expect(mockValues.get('uploadOverMobileData')).toBe(true);
    expect(prefs.getUploadOverMobileData()).toBe(true);
  });

  it('defaults cameraStartsIn to public and writes public/local_only to MMKV', () => {
    const prefs = loadPrefs();
    expect(prefs.getCameraStartsIn()).toBe('public');
    prefs.setCameraStartsIn('local_only');
    expect(mockValues.get('cameraStartsIn')).toBe('local_only');
    expect(prefs.getCameraStartsIn()).toBe('local_only');
    prefs.setCameraStartsIn('public');
    expect(mockValues.get('cameraStartsIn')).toBe('public');
    expect(prefs.getCameraStartsIn()).toBe('public');
  });
});
