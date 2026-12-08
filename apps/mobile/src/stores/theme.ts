import { colorScheme } from 'nativewind';
import { createMMKV } from 'react-native-mmkv';
import { create } from 'zustand';

export type ThemePreference = 'system' | 'light' | 'dark';

const THEME_KEY = 'theme';
const preferences = createMMKV({ id: 'device-preferences' });

export function parseThemePreference(raw: string | undefined): ThemePreference {
  if (raw === 'light' || raw === 'dark' || raw === 'system') {
    return raw;
  }
  return 'system';
}

interface ThemeState {
  theme: ThemePreference;
  setTheme: (next: ThemePreference) => void;
}

// The device's Appearance preference (spec §4.19, D-140). Stored in MMKV `device-preferences` and
// applied through NativeWind's `colorScheme.set` (which drives Appearance.setColorScheme on RN 0.88
// so both Tailwind tokens and native platform chrome follow).
export const useThemeStore = create<ThemeState>()((set) => ({
  theme: parseThemePreference(preferences.getString(THEME_KEY)),
  setTheme: (next) => {
    preferences.set(THEME_KEY, next);
    colorScheme.set(next);
    set({ theme: next });
  },
}));

export function initializeTheme(): void {
  const stored = parseThemePreference(preferences.getString(THEME_KEY));
  colorScheme.set(stored);
  useThemeStore.setState({ theme: stored });
}
