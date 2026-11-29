import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockStorage = new Map<string, string>();
const mockSetColorScheme = jest.fn<(value: 'light' | 'dark' | 'system') => void>();

jest.mock('react-native-mmkv', () => ({
  createMMKV: () => ({
    getString: (key: string) => mockStorage.get(key),
    set: (key: string, value: string | number | boolean) => {
      mockStorage.set(key, String(value));
    },
  }),
}));

jest.mock('nativewind', () => ({
  colorScheme: { set: mockSetColorScheme },
}));

describe('theme store (S-29)', () => {
  beforeEach(() => {
    mockStorage.clear();
    mockSetColorScheme.mockClear();
  });

  function loadStore() {
    let mod: typeof import('@/stores/theme');
    jest.isolateModules(() => {
      mod = jest.requireActual('@/stores/theme');
    });
    return mod!;
  }

  it('defaults to system when MMKV has no stored theme or an invalid value', () => {
    const { parseThemePreference, useThemeStore } = loadStore();
    expect(parseThemePreference(undefined)).toBe('system');
    expect(parseThemePreference('sepia')).toBe('system');
    expect(useThemeStore.getState().theme).toBe('system');

    mockStorage.set('theme', 'invalid');
    const reloaded = loadStore();
    reloaded.initializeTheme();
    expect(reloaded.useThemeStore.getState().theme).toBe('system');
    expect(mockSetColorScheme).toHaveBeenCalledWith('system');
  });

  it('persists light/dark/system to MMKV and applies NativeWind colorScheme', () => {
    const { useThemeStore } = loadStore();
    useThemeStore.getState().setTheme('dark');
    expect(mockStorage.get('theme')).toBe('dark');
    expect(useThemeStore.getState().theme).toBe('dark');
    expect(mockSetColorScheme).toHaveBeenCalledWith('dark');

    useThemeStore.getState().setTheme('light');
    expect(mockStorage.get('theme')).toBe('light');
    expect(useThemeStore.getState().theme).toBe('light');
    expect(mockSetColorScheme).toHaveBeenCalledWith('light');

    useThemeStore.getState().setTheme('system');
    expect(mockStorage.get('theme')).toBe('system');
    expect(useThemeStore.getState().theme).toBe('system');
    expect(mockSetColorScheme).toHaveBeenCalledWith('system');
  });

  it('initializeTheme restores the saved preference on launch', () => {
    mockStorage.set('theme', 'dark');
    const { initializeTheme, useThemeStore } = loadStore();
    initializeTheme();
    expect(useThemeStore.getState().theme).toBe('dark');
    expect(mockSetColorScheme).toHaveBeenCalledWith('dark');
  });
});
