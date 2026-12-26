import { Stack, useRouter } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { BarIconButton } from '@/components/ui/bar-icon-button';
import { Button } from '@/components/ui/button';
import { FormMessage } from '@/components/ui/form-message';
import { GLYPH } from '@/components/ui/glyph';
import { Row, Section, SectionGap } from '@/components/ui/grouped';
import { Icon } from '@/components/ui/icon';
import { recheckEvent, useEvent } from '@/features/event-shell/use-event';
import { summarize } from '@/features/references/reference-state';
import { useReferences } from '@/features/references/use-references';
import { useTokenColor } from '@/hooks/use-token-color';
import { ApiError } from '@/lib/api';
import { byPlatform } from '@/lib/copy';
import { useAuthStore } from '@/stores/auth';

import { activateEventDnp, dnpActivationState, dnpProblem } from './dnp-state';

const IOS = Platform.OS === 'ios';

// Full per-event Do Not Publish explanation and confirmation screen (spec §2.5.11, D-129, D-183).
// Never a toggle: requires an accepted reference photo in this event (root invariant 8) and the
// explicit understanding checkbox before calling POST /events/{eventId}/do-not-publish.
export function DnpScreen({ eventId }: { eventId: string }) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const owner = useAuthStore((state) => state.userId);
  const eventQuery = useEvent(eventId);
  const referencesQuery = useReferences(eventId);
  const text = useTokenColor('textPrimary');
  const background = useTokenColor('background');

  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const eventName = eventQuery.data?.event.name ?? 'this event';
  const references = referencesQuery.data?.references;
  const summary = summarize(references ?? []);
  const state = dnpActivationState({
    dnpActivatedAt: eventQuery.data?.dnpActivatedAt,
    references,
    checked,
  });

  const canConfirm = state === 'ready' && !busy && owner !== null;
  const canCheck = state !== 'missing_reference' && state !== 'active' && !busy;

  async function confirm() {
    if (!canConfirm || owner === null) return;
    setBusy(true);
    setProblem(null);
    try {
      await activateEventDnp(owner, eventId);
      router.back();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'no_accepted_reference') {
        void referencesQuery.refetch();
      } else if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
        recheckEvent(eventId);
      }
      setProblem(dnpProblem(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <View className="flex-1 bg-background">
      <Stack.Screen
        options={
          IOS
            ? {
                headerShown: true,
                title: 'Do Not Publish',
                headerTransparent: true,
                headerShadowVisible: false,
                headerTitleStyle: { color: text },
                headerTintColor: text,
                headerBackButtonDisplayMode: 'minimal',
                contentStyle: { backgroundColor: background },
              }
            : { headerShown: false }
        }
      />

      {IOS ? null : (
        <View style={{ paddingTop: insets.top }}>
          <View className="h-16 flex-row items-center gap-1 pl-1 pr-4">
            <BarIconButton
              testID="dnp.back"
              glyph={GLYPH.back}
              label="Back"
              onPress={() => router.back()}
            />
            <Text
              accessibilityRole="header"
              numberOfLines={1}
              className="flex-1 px-1 font-h2 text-h2 text-textPrimary">
              Do Not Publish
            </Text>
          </View>
        </View>
      )}

      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1 bg-background"
        contentContainerClassName="pb-8 pt-4">
        <View className="gap-3 pb-6 ios:items-center ios:px-6 android:px-4">
          {IOS ? (
            <View className="h-14 w-14 items-center justify-center rounded-full bg-surfaceMuted">
              <Icon name="shield-check" size={28} className="text-textSecondary" />
            </View>
          ) : null}
          <Text
            accessibilityRole="header"
            className="font-h1 text-h1 text-textPrimary ios:text-center">
            {byPlatform(`Hide Your Face in ${eventName}`, `Hide your face in ${eventName}`)}
          </Text>
          <Text className="font-body text-body text-textSecondary ios:text-center">
            Everyone else at this event sees a blur instead of your face.
          </Text>
        </View>

        <Section
          header={byPlatform('What Happens', 'What happens')}
          footer="It hides faces it recognizes. If you find a photo where your face isn't blurred, draw a blur over it.">
          <Row
            testID="dnp.in-this-event"
            leading={<Icon name="eye-off" size={20} className="text-textSecondary" />}
            title="In this event's photos, everyone else sees a blur where your face is, the organizer included."
          />
          <Row
            testID="dnp.photos-already-shared-here"
            leading={<Icon name="images" size={20} className="text-textSecondary" />}
            title="Photos already shared here are blurred too. That takes a few minutes."
          />
          <Row
            testID="dnp.your-profile-photo-shows"
            leading={<Icon name="user" size={20} className="text-textSecondary" />}
            title="Your profile photo shows as your initials in this event."
          />
          <Row
            testID="dnp.permanent"
            leading={<Icon name="lock" size={20} className="text-textSecondary" />}
            title="It's permanent for this event. Nobody can turn it off, including you."
          />
          <Row
            testID="dnp.your-other-events-aren"
            leading={<Icon name="calendar" size={20} className="text-textSecondary" />}
            title="Your other events aren't affected. Turn it on in each one where you want it."
          />
        </Section>

        <SectionGap />

        <Section header="Matching">
          {referencesQuery.isPending ? (
            <Row
              testID="dnp.checking-your-reference-photos"
              leading={<ActivityIndicator className="text-textSecondary" />}
              title="Checking your reference photos"
            />
          ) : referencesQuery.isError && !referencesQuery.data ? (
            <Row
              testID="dnp.reference-photos-could-not"
              title="Reference photos could not be loaded"
              subtitle="Tap to try again"
              onPress={() => void referencesQuery.refetch()}
            />
          ) : summary.ready === 0 ? (
            <>
              <Row
                testID="dnp.references-problem"
                leading={<Icon name="circle-alert" size={20} className="text-danger" />}
                title={
                  summary.checking > 0
                    ? byPlatform('Reference Photo Still Checking', 'Reference photo still checking')
                    : byPlatform('No Ready Reference Photo Yet', 'No ready reference photo yet')
                }
                subtitle={
                  summary.checking > 0
                    ? 'Do Not Publish needs at least one accepted photo of you alone before it can turn on.'
                    : `Add at least one solo photo of yourself in ${eventName} before turning on Do Not Publish.`
                }
              />
              <Row
                testID="dnp.add-reference-photo"
                title={byPlatform('Add Reference Photo', 'Add reference photo')}
                action
                chevron
                onPress={() =>
                  router.push({
                    pathname: '/event-preferences/[eventId]/references',
                    params: { eventId },
                  })
                }
              />
            </>
          ) : (
            <Row
              testID="dnp.references-ready"
              leading={<Icon name="check" size={20} className="text-success" />}
              title={
                summary.ready === 1
                  ? '1 ready reference photo'
                  : `${summary.ready} ready reference photos`
              }
              chevron
              onPress={() =>
                router.push({
                  pathname: '/event-preferences/[eventId]/references',
                  params: { eventId },
                })
              }
            />
          )}
        </Section>

        {problem ? (
          <View className="pt-4 ios:px-5 android:px-4">
            <FormMessage message={problem} />
          </View>
        ) : null}
      </ScrollView>

      {state === 'active' ? (
        <View
          style={{ paddingBottom: Math.max(insets.bottom, 16) }}
          className="border-t border-border bg-background px-5 pt-3">
          <View className="flex-row items-center justify-center gap-2 rounded-full bg-surfaceMuted py-3">
            <Icon name="lock" size={16} className="text-textSecondary" />
            <Text className="font-buttonLabel text-body text-textSecondary">
              Do Not Publish is Active
            </Text>
          </View>
        </View>
      ) : (
        <View
          style={{ paddingBottom: Math.max(insets.bottom, 16) }}
          className="gap-3 border-t border-border bg-background px-5 pt-3">
          <Pressable
            testID="dnp.understand"
            accessibilityRole="checkbox"
            accessibilityLabel="I understand this is permanent."
            accessibilityState={{ checked, disabled: !canCheck }}
            disabled={!canCheck}
            onPress={() => setChecked((current) => !current)}
            className={`ios:min-h-11 android:min-h-[48px] flex-row items-center gap-3 ${!canCheck ? 'opacity-45' : ''}`}>
            <View
              className={`h-6 w-6 items-center justify-center border-2 ios:rounded-full android:rounded-sm ${
                checked ? 'border-accent bg-accent' : 'border-borderStrong bg-transparent'
              }`}>
              {checked ? (
                <Icon name="check" size={15} className="text-textPrimary dark:text-background" />
              ) : null}
            </View>
            <Text className="flex-1 font-body text-body text-textPrimary">
              I understand this is permanent.
            </Text>
          </Pressable>
          <Button
            testID="dnp.turn-on-do-not"
            label={byPlatform('Turn On Do Not Publish', 'Turn on Do Not Publish')}
            busy={busy}
            disabled={!canConfirm}
            onPress={() => void confirm()}
          />
        </View>
      )}
    </View>
  );
}
