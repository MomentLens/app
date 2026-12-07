// The screen catalog's link handler and index (D-198).
//
// `momentlens-test://catalog/<screen>?state=<state>&theme=<light|dark>&role=<role>` turns the
// catalog on with that state and replaces itself with the screen. `momentlens-test://catalog`
// lists every entry, and taps open each in its first state.
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Row, Section } from '@/components/ui/grouped';
import { CATALOG_ENTRIES, findEntry, type CatalogEntry } from '@/features/catalog/entries';
import { eventQueryKey } from '@/features/event-shell/use-event';
import { attendeeQueryOptions } from '@/features/manage/use-attendees';
import { getEvent } from '@/lib/api';
import { queryClient } from '@/lib/query-client';
import { enterCatalog, leavePendingInvite, startCatalogDraft } from '@/features/catalog/session';
import { unanswered } from '@/features/catalog/transport';
import {
  CATALOG_ROLES,
  CATALOG_STATES,
  IDS,
  type CatalogRole,
  type CatalogState,
} from '@/features/catalog/world';

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T | null {
  if (value === undefined) return fallback;
  return allowed.includes(value as T) ? (value as T) : null;
}

async function open(
  entry: CatalogEntry,
  state: CatalogState,
  role: CatalogRole,
  theme: 'light' | 'dark',
) {
  enterCatalog({
    state,
    role,
    theme,
    auth: entry.auth ?? 'signedIn',
    consentRequired: entry.consentRequired ?? false,
    unavailable: entry.unavailable ?? false,
  });
  leavePendingInvite(entry.pendingInvite === true);
  if (entry.draft) startCatalogDraft(entry.draft);
  // The attendee sheet opens from Attendees, inside the event, so both are in the cache by then.
  // The route passes the list's default filters, `search: ''`, so this fills the key it reads.
  if (entry.preload === 'attendees')
    await Promise.all([
      queryClient.prefetchQuery({
        queryKey: eventQueryKey(IDS.event),
        queryFn: ({ signal }) => getEvent(IDS.event, signal),
      }),
      queryClient.prefetchInfiniteQuery(attendeeQueryOptions(IDS.event, { search: '' })),
    ]);
  // The root Stack's guards read the stores just set, and open the screen's group only once they
  // render again. A replace sent before that lands on a closed group and goes nowhere.
  requestAnimationFrame(() => router.replace(entry.href as never));
}

type Resolved =
  | { entry: CatalogEntry; state: CatalogState; role: CatalogRole; theme: 'light' | 'dark' }
  | { problem: string };

function resolve(params: {
  screen?: string;
  state?: string;
  theme?: string;
  role?: string;
}): Resolved | null {
  if (params.screen === undefined) return null;
  const entry = findEntry(params.screen);
  if (!entry) return { problem: `No catalog entry is named ${params.screen}.` };
  const roles = entry.roles ?? (['admin'] as const);
  const state = pick(params.state, entry.states, entry.states[0]);
  const role = pick(params.role, roles, 'admin');
  const theme = pick(params.theme, ['light', 'dark'] as const, 'light');
  if (!state || !role || !theme)
    return {
      problem: `${entry.screen} takes state ${entry.states.join(', ')}, role ${roles.join(', ')} and theme light or dark.`,
    };
  return { entry, state, role, theme };
}

export function CatalogScreen() {
  const params = useLocalSearchParams<{
    screen?: string;
    state?: string;
    theme?: string;
    role?: string;
  }>();
  const resolved = resolve(params);
  const target = resolved !== null && 'entry' in resolved ? resolved : null;
  const problem = resolved !== null && 'problem' in resolved ? resolved.problem : null;

  useEffect(() => {
    if (target) void open(target.entry, target.state, target.role, target.theme);
    // The link's parameters decide the target; a new object each render is the same target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.screen, params.state, params.theme, params.role]);

  const insets = useSafeAreaInsets();
  if (target) return <View className="flex-1 bg-background" />;

  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerStyle={{ paddingTop: insets.top + 16, paddingBottom: insets.bottom + 24 }}>
      <View className="gap-1 px-5 pb-4">
        <Text accessibilityRole="header" className="font-h1 text-h1 text-textPrimary">
          Screen catalog
        </Text>
        <Text className="font-bodySecondary text-bodySecondary text-textSecondary">
          {problem ??
            `${CATALOG_ENTRIES.length} screens. States: ${CATALOG_STATES.join(', ')}. Roles: ${CATALOG_ROLES.join(', ')}.`}
        </Text>
      </View>
      {unanswered.size > 0 ? (
        <Section header="Requests with no fixture" headerTone="danger">
          {[...unanswered].map((request) => (
            <Row key={request} testID={`catalog.unanswered-${request}`} title={request} />
          ))}
        </Section>
      ) : null}
      <Section header="Screens">
        {CATALOG_ENTRIES.map((entry) => (
          <Row
            key={entry.screen}
            testID={`catalog.${entry.screen}`}
            title={entry.screen}
            subtitle={entry.states.join(' · ')}
            chevron
            onPress={() => void open(entry, entry.states[0], 'admin', 'light')}
          />
        ))}
      </Section>
    </ScrollView>
  );
}
