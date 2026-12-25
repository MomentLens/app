import { Stack, useRouter } from 'expo-router';
import { ActivityIndicator, Platform, ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Avatar } from '@/components/ui/avatar';
import { BarIconButton } from '@/components/ui/bar-icon-button';
import { GlassButton } from '@/components/ui/glass-button';
import { GLYPH } from '@/components/ui/glyph';
import { Row, Section, SectionGap } from '@/components/ui/grouped';
import { Icon } from '@/components/ui/icon';
import { useEvent } from '@/features/event-shell/use-event';
import { summarize } from '@/features/references/reference-state';
import { useReferences } from '@/features/references/use-references';
import { useMyProfile } from '@/hooks/use-my-profile';
import { useTokenColor } from '@/hooks/use-token-color';
import { byPlatform } from '@/lib/copy';
import { useAuthStore } from '@/stores/auth';

import { dnpKnown, wasDnpJustActivated } from './dnp-state';

const IOS = Platform.OS === 'ios';

// Per-event preferences opened from the Event shell header avatar (spec §2.5.11, D-132).
export function EventPreferencesScreen({ eventId }: { eventId: string }) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const owner = useAuthStore((state) => state.userId);
  const profile = useMyProfile();
  const eventQuery = useEvent(eventId);
  const referencesQuery = useReferences(eventId);
  const text = useTokenColor('textPrimary');
  const background = useTokenColor('background');

  const eventName = eventQuery.data?.event.name ?? 'this event';
  const dnp = dnpKnown(eventQuery.data, eventQuery.isFetching);
  const dnpActive = dnp === 'on';
  const blurringNow = dnpActive && wasDnpJustActivated(owner, eventId);
  const summary = summarize(referencesQuery.data?.references ?? []);

  // A list that could not be read is not a list of none.
  const referencesValue = referencesQuery.isPending
    ? undefined
    : referencesQuery.data === undefined
      ? 'Could not load'
      : String(summary.ready);
  const referencesSubtitle = referencesQuery.isPending
    ? 'Loading'
    : referencesQuery.data === undefined
      ? 'Could not load'
      : summary.checking > 0 && summary.ready === 0
        ? `${summary.checking} checking`
        : `${summary.ready} ready`;

  const footer = dnpActive
    ? `Everyone else sees a blur where your face is in ${eventName}'s photos. It can't be turned off for this event. Your other events aren't affected.`
    : `Find ${byPlatform('My Photos', 'my photos')} and Do Not Publish match your face against the photos you add here, as you look at ${eventName}. Other events keep their own.`;

  function close() {
    if (router.canDismiss()) {
      router.dismiss();
    } else {
      router.back();
    }
  }

  return (
    <View className="flex-1 bg-background">
      <Stack.Screen
        options={
          IOS
            ? {
                headerShown: true,
                title: byPlatform('Event Preferences', 'Event preferences'),
                headerTransparent: true,
                headerShadowVisible: false,
                headerTitleStyle: { color: text },
                headerTintColor: text,
                headerBackVisible: false,
                contentStyle: { backgroundColor: background },
                unstable_headerLeftItems: () => [
                  {
                    type: 'custom',
                    hidesSharedBackground: true,
                    element: (
                      <GlassButton testID="event-preferences.close" label="Close" onPress={close}>
                        <Icon name="x" size={18} className="text-textPrimary" />
                      </GlassButton>
                    ),
                  },
                ],
              }
            : { headerShown: false }
        }
      />

      {IOS ? null : (
        <View style={{ paddingTop: insets.top }}>
          <View className="h-16 flex-row items-center gap-1 pl-1 pr-4">
            <BarIconButton
              testID="event-preferences.close-2"
              glyph={GLYPH.close}
              label="Close"
              onPress={close}
            />
            <Text
              accessibilityRole="header"
              numberOfLines={1}
              className="flex-1 px-1 font-h2 text-h2 text-textPrimary">
              Event preferences
            </Text>
          </View>
        </View>
      )}

      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1 bg-background"
        contentContainerClassName="pb-10 pt-3">
        <Section>
          <Row
            testID="event-preferences.profile"
            leading={<Avatar size={48} />}
            leadingWidth={48}
            chevron
            onPress={() =>
              router.push({
                pathname: '/event-preferences/[eventId]/account-settings',
                params: { eventId },
              })
            }>
            <Text className="font-h2 text-body text-textPrimary">
              {profile.data?.fullName ?? ' '}
            </Text>
            <Text className="font-bodySecondary text-bodySecondary text-textSecondary">
              {byPlatform('Account Settings', 'Account settings')}
            </Text>
          </Row>
        </Section>

        {blurringNow ? (
          <>
            <SectionGap />
            <Section>
              <Row
                testID="event-preferences.blurring-your-face"
                leading={<ActivityIndicator className="text-accent" />}
                leadingWidth={32}
                title={byPlatform('Blurring Your Face', 'Blurring your face')}
                subtitle={`Updating the photos you're in at ${eventName}. You can keep using the app.`}
              />
            </Section>
          </>
        ) : null}

        <SectionGap />

        <Section header={byPlatform('This Event', 'This event')} footer={footer}>
          <Row
            testID="event-preferences.reference-photos"
            leading={<Icon name="user-square" size={20} className="text-accentText" />}
            title={byPlatform('Reference Photos', 'Reference photos')}
            {...(IOS
              ? {
                  value: referencesValue,
                  trailing: referencesQuery.isPending ? <ActivityIndicator /> : undefined,
                }
              : { subtitle: referencesSubtitle })}
            chevron
            onPress={() =>
              router.push({
                pathname: '/event-preferences/[eventId]/references',
                params: { eventId },
              })
            }
          />
          {dnpActive ? (
            <Row
              testID="event-preferences.do-not-publish"
              leading={<Icon name="shield-check" size={20} className="text-accentText" />}
              title="Do Not Publish"
              trailing={
                <View className="flex-row items-center gap-1.5 rounded-full bg-surfaceMuted px-3 py-1.5">
                  <Icon name="lock" size={14} className="text-textSecondary" />
                  <Text className="font-fieldLabel text-bodySecondary text-textSecondary">
                    Active
                  </Text>
                </View>
              }
              accessibilityLabel="Do Not Publish, Active"
            />
          ) : dnp !== 'off' ? (
            <Row
              testID="event-preferences.do-not-publish-unknown"
              leading={<Icon name="shield-check" size={20} className="text-accentText" />}
              title="Do Not Publish"
              subtitle={dnp === 'loading' ? 'Loading' : 'Could not load. Tap to try again.'}
              trailing={dnp === 'loading' ? <ActivityIndicator /> : undefined}
              onPress={dnp === 'failed' ? () => void eventQuery.refetch() : undefined}
            />
          ) : (
            <Row
              testID="event-preferences.do-not-publish-off"
              leading={<Icon name="shield-check" size={20} className="text-accentText" />}
              title="Do Not Publish"
              {...(IOS ? { value: 'Off' } : { subtitle: 'Off' })}
              chevron
              onPress={() =>
                router.push({
                  pathname: '/event-preferences/[eventId]/dnp',
                  params: { eventId },
                })
              }
            />
          )}
        </Section>
      </ScrollView>
    </View>
  );
}
