// The screen catalog's link handler and index (D-198).
//
// `momentlens-test://catalog/<screen>?state=<state>&theme=<light|dark>&role=<role>` turns the
// catalog on with that state and replaces itself with the screen. `momentlens-test://catalog`
// lists every entry, and taps open each in its loaded state.
import { router, useLocalSearchParams, useNavigationContainerRef } from 'expo-router';
import { colorScheme } from 'nativewind';
import { useEffect, useRef, useState } from 'react';
import { Keyboard, ScrollView, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Row, Section } from '@/components/ui/grouped';
import { catalogAllowed } from '@/features/catalog/allowed';
import { focusedRoute, markWhenDrawn, type DrawnTarget } from '@/features/catalog/drawn';
import { CATALOG_ENTRIES, type CatalogEntry } from '@/features/catalog/entries';
import {
  defaultCatalogState,
  keepOnlyCatalog,
  resolveCatalogParams,
  type CatalogNavigation,
  type CatalogNavState,
} from '@/features/catalog/navigation';
import { enterCatalog, leavePendingInvite, startCatalogDraft } from '@/features/catalog/session';
import { unanswered } from '@/features/catalog/transport';
import {
  CATALOG_ROLES,
  CATALOG_STATES,
  IDS,
  type CatalogRole,
  type CatalogState,
} from '@/features/catalog/world';
import { eventQueryKey } from '@/features/event-shell/use-event';
import { attendeeQueryOptions } from '@/features/manage/use-attendees';
import { getEvent } from '@/lib/api';
import { queryClient } from '@/lib/query-client';

async function open(
  navigation: CatalogNavigation,
  entry: CatalogEntry,
  state: CatalogState,
  role: CatalogRole,
  theme: 'light' | 'dark',
) {
  keepOnlyCatalog(navigation);
  enterCatalog({
    state,
    role,
    theme,
    auth: entry.auth ?? 'signedIn',
    consentRequired: entry.consentRequired ?? false,
    unavailable: entry.unavailable ?? false,
  });
  if (entry.draft) startCatalogDraft(entry.draft);
  // The attendee sheet opens from Attendees, inside the event, so both are in the cache by then.
  // The route passes the list's default filters, `search: ''`, so this fills the key it reads.
  if (entry.preload === 'attendees') {
    await Promise.all([
      queryClient.prefetchQuery({
        queryKey: eventQueryKey(IDS.event),
        queryFn: ({ signal }) => getEvent(IDS.event, signal),
      }),
      queryClient.prefetchInfiniteQuery(attendeeQueryOptions(IDS.event, { search: '' })),
    ]);
  }
  return {
    href: entry.href,
    pendingInvite: entry.pendingInvite === true,
    target: { screen: entry.screen, route: entry.opens ?? entry.route, state, role, theme },
  };
}

// Under the real app id the link does nothing but say so.
export function CatalogScreen() {
  return catalogAllowed() ? <Catalog /> : <NotHere />;
}

function NotHere() {
  const insets = useSafeAreaInsets();
  return (
    <View className="flex-1 bg-background px-5" style={{ paddingTop: insets.top + 16 }}>
      <Text accessibilityRole="header" className="font-h1 text-h1 text-textPrimary">
        Screen catalog
      </Text>
      <Text className="font-body text-body text-textSecondary">
        The catalog opens only in the test app, because it would change this one&apos;s data.
      </Text>
    </View>
  );
}

function Catalog() {
  const params = useLocalSearchParams<{
    screen?: string;
    state?: string;
    theme?: string;
    role?: string;
  }>();
  const navigation = useNavigationContainerRef();
  const resolved = resolveCatalogParams(params);
  const target = resolved !== null && 'entry' in resolved ? resolved : null;
  const problem = resolved !== null && 'problem' in resolved ? resolved.problem : null;

  // The root Stack's guards read the stores open() sets, and open the screen's group only once they
  // render again. A replace sent before that lands on a closed group and goes nowhere. An effect
  // runs after the commit that carries those stores, so the replace waits on that render rather
  // than on a guess of how many frames it takes. Wrapping `{ href, seq }` ensures opening the same
  // href with a different state, role, or theme still triggers replace, and `requestSeq` drops
  // superseded async preloads (such as attendee).
  //
  // The invite for Join Confirm is left here, not in open(). Join Confirm clears the pending invite
  // when its route is removed, and Expo Router 58 reports that removal in a layout effect after the
  // commit that applies keepOnlyCatalog's RESET. Saved in open(), the invite for one Join Confirm
  // was cleared by the removal of the one before it, and the screen redirected to Events. This
  // effect runs after that commit's layout effects.
  const [pending, setPending] = useState<{
    href: string;
    pendingInvite: boolean;
    target: DrawnTarget;
    seq: number;
  } | null>(null);
  const requestSeq = useRef(0);
  useEffect(() => {
    if (!pending) return;
    leavePendingInvite(pending.pendingInvite);
    router.replace(pending.href as never);
    markWhenDrawn(pending.target, {
      route: () => focusedRoute(navigation.getRootState() as CatalogNavState | undefined),
      fetching: () => queryClient.isFetching(),
      theme: () => colorScheme.get() ?? 'light',
      keyboardComing: () =>
        TextInput.State.currentlyFocusedInput() !== null && !Keyboard.isVisible(),
    });
  }, [navigation, pending]);
  const go = (...args: Parameters<typeof open>) => {
    const seq = ++requestSeq.current;
    void open(...args).then((opened) => {
      if (requestSeq.current === seq) setPending({ ...opened, seq });
    });
  };

  useEffect(() => {
    if (target) go(navigation, target.entry, target.state, target.role, target.theme);
    return () => {
      requestSeq.current += 1;
    };
    // The link's parameters decide the target; a new object each render is the same target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.screen, params.state, params.theme, params.role]);

  const insets = useSafeAreaInsets();
  // e2e/capture.mjs reads this testID as "the link arrived but the screen has not opened yet", so
  // it never saves this empty view as the target screen.
  if (target) return <View testID="catalog-pending" className="flex-1 bg-background" />;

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
            onPress={() => go(navigation, entry, defaultCatalogState(entry), 'admin', 'light')}
          />
        ))}
      </Section>
    </ScrollView>
  );
}
