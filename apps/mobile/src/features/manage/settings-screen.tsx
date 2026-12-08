import { useRouter } from 'expo-router';
import { usePreventRemove } from 'expo-router/react-navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ActionSheetIOS, ActivityIndicator, Alert, Platform, Text, View } from 'react-native';

import { Button } from '@/components/ui/button';
import { FieldGroup } from '@/components/ui/field-group';
import { FormMessage } from '@/components/ui/form-message';
import { GLYPH, Glyph } from '@/components/ui/glyph';
import { Row, Section } from '@/components/ui/grouped';
import { TextField } from '@/components/ui/text-field';
import { Toggle } from '@/components/ui/toggle';
import { tabHref } from '@/features/event-shell/tabs';
import { useEvent } from '@/features/event-shell/use-event';
import { CoverField } from '@/features/events/cover-field';
import type { DraftCover } from '@/features/events/draft';
import { formatEventDates } from '@/features/events/format';
import {
  approvalNote,
  archiveConfirmCopy,
  deleteConfirmCopy,
  settingsPatch,
  settingsProblems,
  shownSettings,
  stillWaitingMessage,
  switchMessage,
  type DangerAction,
  type SettingsEdits,
} from '@/features/manage/settings';
import { SettingsFrame } from '@/features/manage/settings-frame';
import {
  archiveThisEvent,
  deleteThisEvent,
  freshSettings,
  saveCover,
  saveDetails,
  useEventSettings,
} from '@/features/manage/use-event-settings';
import { byPlatform } from '@/lib/copy';

const IOS = Platform.OS === 'ios';

// An alert with Cancel and one action, answered as a promise. Dismissing it on Android counts as
// Cancel.
function ask(
  title: string,
  message: string,
  action: string,
  destructive = false,
): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(
      title,
      message,
      [
        { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
        {
          text: action,
          style: destructive ? 'destructive' : 'default',
          onPress: () => resolve(true),
        },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

function askArchive(eventName: string): Promise<boolean> {
  const copy = archiveConfirmCopy(eventName, IOS);
  if (!IOS) {
    return ask(copy.title ?? `Archive ${eventName}?`, copy.message, copy.action);
  }
  return new Promise((resolve) => {
    ActionSheetIOS.showActionSheetWithOptions(
      {
        message: copy.message,
        options: [copy.action, 'Cancel'],
        cancelButtonIndex: 1,
      },
      (index) => resolve(index === 0),
    );
  });
}

// Event Settings (spec §2.5.7, D-142, D-185): the event's name, description, cover, Approval Mode
// and Danger Zone, for the Admin. Save stays off until something differs from what is saved, sends
// only what changed, and then uploads a picked cover. A switch to auto with anyone pending asks
// first, naming each Photographer it lets in. The dates follow the sub-events and change only in
// the Schedule (D-88).
export function SettingsScreen({ eventId }: { eventId: string }) {
  const router = useRouter();
  const event = useEvent(eventId).data?.event;
  const query = useEventSettings(eventId);
  const settings = query.data;
  const [edits, setEdits] = useState<SettingsEdits>({});
  const [cover, setCover] = useState<DraftCover | null>(null);
  // A picked photo still being re-encoded. Save waits for it, or the save would go without it.
  const [preparingCover, setPreparingCover] = useState(false);
  const [saving, setSaving] = useState(false);
  const [acting, setActing] = useState<DangerAction | null>(null);
  // Set before the first await, so a second tap that lands before `saving`/`acting` re-renders
  // starts no second write.
  const savingNow = useRef(false);
  const actingNow = useRef(false);
  const [closing, setClosing] = useState<'back' | 'home' | null>(null);
  // Set by Discard, so the blocked way out can go ahead.
  const [discarded, setDiscarded] = useState(false);
  const [showProblems, setShowProblems] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const busy = saving || acting !== null;
  const shown = settings ? shownSettings(settings, edits) : null;
  const dirty =
    settings !== undefined && (settingsPatch(settings, edits) !== null || cover !== null);
  const problems = shown && showProblems ? settingsProblems(shown) : {};

  // Leaving with changes asks first, a photo still being prepared counting as one, and nothing
  // leaves while a write is running, so the write's own way back never pops the hub instead. Once
  // Save finishes the screen closes itself; once Delete finishes it opens Home in the deleted
  // state.
  // expo-router 58 refuses an action dispatched while prevention is on: Discard turns it off and
  // repeats the blocked action.
  usePreventRemove(
    !discarded && closing === null && (busy || dirty || preparingCover),
    ({ repeat }) => {
      if (busy) return;
      Alert.alert(
        byPlatform('Discard Changes?', 'Discard changes?'),
        'What you changed here has not been saved.',
        [
          { text: byPlatform('Keep Editing', 'Keep editing'), style: 'cancel' },
          {
            text: 'Discard',
            style: 'destructive',
            onPress: () => {
              setDiscarded(true);
              repeat();
            },
          },
        ],
      );
    },
  );
  useEffect(() => {
    if (closing === 'back') router.back();
    else if (closing === 'home') router.replace(tabHref(eventId, 'home'));
  }, [closing, eventId, router]);

  function edit(change: SettingsEdits) {
    setEdits((current) => ({ ...current, ...change }));
  }

  function begin() {
    savingNow.current = true;
    setSaving(true);
  }

  function end() {
    savingNow.current = false;
    setSaving(false);
  }

  function stop(message: string) {
    setProblem(message);
    end();
  }

  async function save() {
    if (savingNow.current || actingNow.current || preparingCover || !settings || !shown) return;
    setShowProblems(true);
    if (Object.keys(settingsProblems(shown)).length > 0) return;
    begin();
    setProblem(null);

    let body = settingsPatch(settings, edits);
    if (body?.approvalMode === 'auto') {
      const fresh = await freshSettings(eventId);
      if (!fresh.ok) {
        stop(fresh.problem);
        return;
      }
      // Read against the settings as they are now: another phone may have switched already.
      body = settingsPatch(fresh.value, edits);
      const message =
        body?.approvalMode === 'auto'
          ? switchMessage(fresh.value.pendingCount, fresh.value.pendingPhotographers)
          : null;
      if (
        message !== null &&
        !(await ask(
          byPlatform('Turn Off Approval Mode?', 'Turn off approval mode?'),
          message,
          'Save',
        ))
      ) {
        end();
        return;
      }
    }

    let waiting: string | null = null;
    if (body !== null) {
      const saved = await saveDetails(eventId, body);
      if (!saved.ok) {
        stop(saved.problem);
        return;
      }
      setEdits({});
      if (body.approvalMode === 'auto') {
        waiting = stillWaitingMessage(saved.value.admitted, saved.value.pendingCount);
      }
    }
    if (cover !== null) {
      const uploaded = await saveCover(eventId, cover, body !== null);
      if (!uploaded.ok) {
        stop(uploaded.problem);
        return;
      }
      setCover(null);
    }

    end();
    setClosing('back');
    if (waiting !== null) {
      Alert.alert(
        byPlatform('Some Requests Are Still Waiting', 'Some requests are still waiting'),
        waiting,
      );
    }
  }

  async function onArchive() {
    if (savingNow.current || actingNow.current || !settings) return;
    actingNow.current = true;
    setActing('archive');
    setProblem(null);
    const confirmed = await askArchive(settings.name);
    if (!confirmed) {
      actingNow.current = false;
      setActing(null);
      return;
    }
    const result = await archiveThisEvent(eventId);
    actingNow.current = false;
    setActing(null);
    if (!result.ok) setProblem(result.problem);
  }

  async function onDelete() {
    if (savingNow.current || actingNow.current || !settings) return;
    actingNow.current = true;
    setActing('delete');
    setProblem(null);
    const copy = deleteConfirmCopy(settings.name);
    const confirmed = await ask(copy.title, copy.message, copy.action, true);
    if (!confirmed) {
      actingNow.current = false;
      setActing(null);
      return;
    }
    const result = await deleteThisEvent(eventId);
    actingNow.current = false;
    setActing(null);
    if (!result.ok) {
      setProblem(result.problem);
      return;
    }
    setEdits({});
    setCover(null);
    setClosing('home');
  }

  const archived = event?.archivedAt !== null && event?.archivedAt !== undefined;
  const dates = event ? formatEventDates(new Date(event.startsAt), new Date(event.endsAt)) : null;
  const manual = shown?.approvalMode === 'manual';
  const note =
    settings && shown
      ? approvalNote(
          settings.approvalMode,
          shown.approvalMode,
          settings.pendingCount,
          settings.pendingPhotographers.length,
        )
      : '';
  const approvalLabel = byPlatform('Approval Mode', 'Approval mode');

  let body: ReactNode;
  if (query.isPending) {
    body = (
      <View className="items-center gap-3 py-24">
        <ActivityIndicator className="text-textSecondary" />
        <Text className="font-bodySecondary text-bodySecondary text-textSecondary">
          Loading the settings
        </Text>
      </View>
    );
  } else if (!settings || !shown) {
    body = (
      <View className="items-center gap-4 px-8 py-24">
        <Text className="text-center font-h2 text-h2 text-textPrimary">
          The settings could not be loaded
        </Text>
        <Text className="text-center font-body text-body text-textSecondary">
          Check the connection and try again.
        </Text>
        <Button
          testID="settings.try-again"
          label={query.isFetching ? 'Trying again' : byPlatform('Try Again', 'Try again')}
          variant="secondary"
          size="small"
          busy={query.isFetching}
          onPress={() => void query.refetch()}
        />
      </View>
    );
  } else {
    body = (
      <>
        {problem ? (
          <View className="ios:px-5 android:px-4">
            <FormMessage message={problem} />
          </View>
        ) : query.isError ? (
          <View className="ios:px-5 android:px-4">
            <FormMessage message="The settings could not be refreshed. They show what was loaded before." />
          </View>
        ) : null}
        <CoverField
          cover={cover}
          saved={settings.cover}
          onChange={setCover}
          onPreparingChange={setPreparingCover}
          disabled={busy}
        />
        <FieldGroup>
          <TextField
            testID="settings.event-name"
            label="Event name"
            value={shown.name}
            onChangeText={(name) => edit({ name })}
            autoCapitalize="words"
            returnKeyType="done"
            editable={!busy}
            error={problems.name}
          />
          <TextField
            testID="settings.description-optional"
            label={byPlatform('Description (Optional)', 'Description (optional)')}
            placeholder="Tell guests what to expect"
            value={shown.description}
            onChangeText={(description) => edit({ description })}
            multiline
            editable={!busy}
            error={problems.description}
          />
        </FieldGroup>
        {/* iOS explains a switch in the section's footer, Android on the row's second line. */}
        <Section footer={IOS ? note : undefined}>
          <Row
            testID="settings.approval-label"
            title={approvalLabel}
            subtitle={IOS ? undefined : note}
            trailing={
              <Toggle
                testID="settings.approval-toggle"
                accessibilityLabel={approvalLabel}
                value={manual}
                disabled={busy}
                onValueChange={(on) => edit({ approvalMode: on ? 'manual' : 'auto' })}
              />
            }
          />
        </Section>
        <Section footer="The dates follow the first and last sub-events. Change them in the Schedule.">
          <Row
            testID="settings.dates"
            title="Dates"
            {...(IOS ? { value: dates ?? undefined } : { subtitle: dates ?? undefined })}
            accessibilityLabel={dates ? `Dates, ${dates}` : 'Dates'}
            accessibilityHint="Opens the Schedule."
            chevron
            disabled={busy}
            onPress={() => router.navigate(tabHref(eventId, 'schedule'))}
          />
        </Section>
        <Section
          header={byPlatform('Danger Zone', 'Danger zone')}
          headerTone="danger"
          footer="Archiving moves the event to Past and stops both invite links. Deleting gives guests 14 days to save their photos, then removes everything.">
          <Row
            testID="settings.archive-event"
            title={byPlatform('Archive Event', 'Archive event')}
            leading={<Glyph name={GLYPH.archive} size={20} tone="textPrimary" />}
            value={archived ? 'Archived' : undefined}
            trailing={
              acting === 'archive' ? (
                <ActivityIndicator className="text-textSecondary" />
              ) : undefined
            }
            disabled={busy || archived}
            onPress={() => void onArchive()}
          />
          <Row
            testID="settings.delete-event"
            title={byPlatform('Delete Event', 'Delete event')}
            leading={<Glyph name={GLYPH.trash} size={20} tone="danger" />}
            destructive
            trailing={
              acting === 'delete' ? <ActivityIndicator className="text-danger" /> : undefined
            }
            disabled={busy}
            onPress={() => void onDelete()}
          />
        </Section>
      </>
    );
  }

  return (
    <SettingsFrame
      title={byPlatform('Event Settings', 'Event settings')}
      save={{
        label: 'Save',
        onPress: () => void save(),
        disabled: !dirty || preparingCover || busy,
        busy: saving,
      }}
      onBack={() => router.back()}>
      {body}
    </SettingsFrame>
  );
}
