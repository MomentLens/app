// Pure navigation helpers for the screen catalog (D-198), kept free of React Native imports so
// Jest unit tests can exercise route pruning and parameter resolution directly.
import type { CatalogEntry } from '@/features/catalog/entries';
import { findEntry } from '@/features/catalog/entries';
import type { CatalogRole, CatalogState } from '@/features/catalog/world';

export interface CatalogNavState {
  key: string;
  index?: number;
  routes: { name: string; state?: unknown }[];
}

export interface CatalogNavigation {
  isReady(): boolean;
  getRootState(): unknown;
  dispatch(action: never): void;
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T | null {
  if (value === undefined) return fallback;
  return allowed.includes(value as T) ? (value as T) : null;
}

// A link opens over the screen the last link opened, and nothing ever closes one, so mounted
// routes climbed from 4 to 97 over 28 links on the Pixel and the JS thread slowed until screens
// stopped drawing. Before each open the catalog resets the Stack it sits in to its own route alone,
// under the same key so it stays mounted, and the replace swaps it for the target. Expo Router
// nests that Stack under the container's single `__root` route, so the reset targets it by key.
export function keepOnlyCatalog(navigation: CatalogNavigation): void {
  if (!navigation.isReady()) return;
  let state = navigation.getRootState() as CatalogNavState | undefined;
  while (state) {
    const focused = state.routes[state.index ?? state.routes.length - 1];
    if (!focused) return;
    if (focused.name.startsWith('catalog')) {
      if (state.routes.length > 1) {
        navigation.dispatch({
          type: 'RESET',
          payload: { index: 0, routes: [focused] },
          target: state.key,
        } as never);
      }
      return;
    }
    state = focused.state as CatalogNavState | undefined;
  }
}

export function defaultCatalogState(entry: CatalogEntry): CatalogState {
  return entry.states.includes('loaded') ? 'loaded' : entry.states[0];
}

export type ResolvedCatalogTarget =
  | { entry: CatalogEntry; state: CatalogState; role: CatalogRole; theme: 'light' | 'dark' }
  | { problem: string };

export function resolveCatalogParams(params: {
  screen?: string;
  state?: string;
  theme?: string;
  role?: string;
}): ResolvedCatalogTarget | null {
  if (params.screen === undefined) return null;
  const entry = findEntry(params.screen);
  if (!entry) return { problem: `No catalog entry is named ${params.screen}.` };
  const roles = entry.roles ?? (['admin'] as const);
  const state = pick(params.state, entry.states, defaultCatalogState(entry));
  const role = pick(params.role, roles, 'admin');
  const theme = pick(params.theme, ['light', 'dark'] as const, 'light');
  if (!state || !role || !theme) {
    return {
      problem: `${entry.screen} takes state ${entry.states.join(', ')}, role ${roles.join(', ')} and theme light or dark.`,
    };
  }
  return { entry, state, role, theme };
}
