import { subEventStatus, type InviteRole, type PresignedImage } from '@momentlens/shared-types';
import { onlineManager } from '@tanstack/react-query';
import { Image } from 'expo-image';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
  type ViewInstance,
} from 'react-native';

import { AnchoredMenu, type MenuAnchor } from '@/components/ui/anchored-menu';
import { Button } from '@/components/ui/button';
import { FormMessage } from '@/components/ui/form-message';
import { Row, Section } from '@/components/ui/grouped';
import { Icon } from '@/components/ui/icon';
import { SheetHandle, SheetToolbar } from '@/components/ui/sheet-toolbar';
import { eventHref } from '@/features/event-shell/tabs';
import { useEvent } from '@/features/event-shell/use-event';
import {
  attendeeActionsReady,
  attendeeCheckInLabel,
  canManuallyCheckIn,
  attendeeInitials,
  attendeeSheetExit,
  findAttendee,
  loadedAttendee,
  saveAttendeeAction,
  useAttendees,
  type AttendeeAction,
  type AttendeeFilters,
} from '@/features/manage/use-attendees';
import { romanNumeral } from '@/features/schedule/schedule';
import { useSubEvents } from '@/features/schedule/use-sub-events';
import { useSheetBottomPadding } from '@/features/schedule/sheet-inset';
import { presignedSource } from '@/lib/images';

const IOS = Platform.OS === 'ios';

// Event-scoped attendee avatar: presigned photo when Do Not Publish allows it, or initials
// (D-35, D-129, D-183).
export function AttendeeInitials({
  fullName,
  avatar,
  size = 48,
}: {
  fullName: string;
  avatar?: PresignedImage | null;
  size?: number;
}) {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ width: size, height: size, borderRadius: size / 2 }}
      className="items-center justify-center overflow-hidden bg-accentTint">
      {avatar ? (
        <Image
          source={presignedSource(avatar)}
          style={{ width: size, height: size }}
          contentFit="cover"
          accessibilityIgnoresInvertColors
        />
      ) : (
        <Text
          className={`${size >= 80 ? 'font-h1 text-h1' : 'font-fieldLabel text-fieldLabel'} text-accentText`}>
          {attendeeInitials(fullName)}
        </Text>
      )}
    </View>
  );
}

export function AttendeeSheet({
  eventId,
  userId,
  filters,
}: {
  eventId: string;
  userId: string;
  filters: AttendeeFilters;
}) {
  const router = useRouter();
  const bottom = useSheetBottomPadding();
  // A cold link has no loaded target. It returns to the list instead of reconstructing a sheet
  // from route params or fetching a different person's profile (D-143).
  const [hadTarget] = useState(() => loadedAttendee(eventId, filters, userId) !== undefined);
  const query = useAttendees(eventId, filters, hadTarget);
  const event = useEvent(eventId);
  const schedule = useSubEvents(eventId);
  const target = findAttendee(query.data, userId);
  // attendeeActionsReady reads the connection when it runs. Subscribing redraws the sheet when it
  // changes, so the rows disable as soon as the phone goes offline.
  const online = useSyncExternalStore(onlineManager.subscribe, () => onlineManager.isOnline());
  const [busy, setBusy] = useState(false);
  const busyNow = useRef(false);
  const mounted = useRef(true);
  const [problem, setProblem] = useState<string | null>(null);
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const roleField = useRef<ViewInstance>(null);
  const eventRole = event.data?.event.role;
  const ready = online && !busy && attendeeActionsReady(eventId, filters);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const returnToList = useCallback(() => {
    router.dismissTo({ pathname: '/event/[id]/manage/attendees', params: { id: eventId } });
  }, [router, eventId]);

  const found =
    hadTarget &&
    target !== undefined &&
    (!filters.subEventId ||
      !schedule.data ||
      schedule.data.subEvents.some((sub) => sub.id === filters.subEventId));
  useEffect(() => {
    const exit = attendeeSheetExit(found, eventRole, event.error);
    if (exit === 'list') returnToList();
    else if (exit === 'event') router.dismissTo(eventHref(eventId, eventRole ?? 'admin'));
  }, [found, eventRole, event.error, returnToList, router, eventId]);

  async function act(action: AttendeeAction) {
    if (!mounted.current || busyNow.current || !target) return;
    busyNow.current = true;
    setBusy(true);
    setProblem(null);
    const result = await saveAttendeeAction(eventId, filters, target, action);
    // The cache refresh finishes even when the sheet closes. It never navigates a person who
    // already left the sheet back into the event.
    if (!mounted.current) return;
    busyNow.current = false;
    setBusy(false);
    if (!result.ok) {
      if (result.returnToList) returnToList();
      else setProblem(result.problem);
    } else if (action.kind !== 'role') returnToList();
  }

  function confirmManualCheckIn() {
    if (!target || !ready || !canManuallyCheckIn(target)) return;
    Alert.alert(
      'Check in ' + target.fullName + ' manually?',
      'This permits uploads to every past and future sub-event in this event. Their phone learns the check-in the next time it refreshes.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Check in', onPress: () => void act({ kind: 'verify' }) },
      ],
    );
  }

  function confirm(kind: 'remove' | 'block') {
    if (!target || !ready) return;
    // Capture the loaded target inside act's current render. A confirm left open while another
    // phone changes it still sends that version, which the local and API guards reject.
    const name = target.fullName;
    Alert.alert(
      `${kind === 'remove' ? 'Remove' : 'Block'} ${name}?`,
      kind === 'remove'
        ? 'Their photos stay in the album. They can join again through a live invite.'
        : 'Their photos stay in the album. They cannot join again through an invite.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: kind === 'remove' ? 'Remove' : 'Block',
          style: 'destructive',
          onPress: () => void act({ kind }),
        },
      ],
    );
  }

  function chooseRole(role: InviteRole) {
    if (!target || role === target.role) return;
    Alert.alert(
      `Change ${target.fullName}'s role?`,
      `They will become a ${role === 'guest' ? 'Guest' : 'Photographer'}. Their photos stay in the album.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Change role', onPress: () => void act({ kind: 'role', role }) },
      ],
    );
  }

  function roleMenu() {
    if (!ready) return;
    if (IOS) {
      ActionSheetIOS.showActionSheetWithOptions(
        { title: 'Role', options: ['Cancel', 'Guest', 'Photographer'], cancelButtonIndex: 0 },
        (index) => {
          if (index === 1) chooseRole('guest');
          else if (index === 2) chooseRole('photographer');
        },
      );
    } else {
      roleField.current?.measureInWindow((x, y, width, height) =>
        setAnchor({ x, y, width, height }),
      );
    }
  }

  if (!target)
    return (
      <View collapsable={false} className="bg-background py-10">
        <ActivityIndicator className="text-textSecondary" />
      </View>
    );
  const roleLabel =
    target.role === 'admin' ? 'Admin' : target.role === 'guest' ? 'Guest' : 'Photographer';
  const joined = new Date(target.requestedAt).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

  return (
    <View collapsable={false} className="bg-background">
      <SheetHandle />
      <SheetToolbar testID="attendee-sheet" onClose={() => router.back()} />
      <ScrollView contentContainerStyle={{ paddingBottom: bottom, gap: 24 }}>
        <View className="ios:items-center ios:gap-3 ios:px-5 android:flex-row android:items-center android:gap-4 android:px-6">
          <AttendeeInitials
            fullName={target.fullName}
            avatar={target.avatar}
            size={IOS ? 80 : 64}
          />
          <View className="gap-1 ios:items-center android:flex-1">
            <Text
              accessibilityRole="header"
              className="font-display text-display text-textPrimary ios:text-center">
              {target.fullName}
            </Text>
            <Text className="font-bodySecondary text-bodySecondary text-textSecondary ios:text-center">
              {roleLabel} · Joined {joined}
            </Text>
          </View>
        </View>
        {problem || query.isError ? (
          <View className="px-5">
            <FormMessage
              message={
                problem ?? 'Attendees could not be refreshed. Refresh before another action.'
              }
            />
          </View>
        ) : null}
        {target.role === 'guest' ? (
          <Section
            header="Check-in"
            footer={
              target.verification.everySubEvent
                ? 'Checked in manually. Uploads are permitted for every sub-event, past and future.'
                : 'Check-in counts per sub-event. Photos wait on their phone until the session they belong to is checked in.'
            }>
            {schedule.data?.subEvents.map((sub, index) => {
              const covered = attendeeCheckInLabel(target, sub.id) !== 'Not checked in';
              const upcoming = subEventStatus(sub, new Date()) === 'upcoming';
              const label = covered ? 'Checked in' : upcoming ? 'Not started' : 'Not yet';
              return (
                <Row
                  testID={`attendee-sheet.sub-event-${sub.id}`}
                  key={sub.id}
                  title={romanNumeral(index + 1) + ' · ' + sub.name}
                  value={label}
                  leading={
                    <Icon
                      name={covered ? 'check' : upcoming ? 'calendar' : 'clock'}
                      className={covered ? 'text-success' : 'text-textMuted'}
                    />
                  }
                  accessibilityLabel={sub.name + ', ' + label}
                />
              );
            }) ?? (
              <Row
                testID="attendee-sheet.check-ins"
                title={schedule.isError ? 'Check-ins could not be loaded' : 'Loading check-ins'}
              />
            )}
            {schedule.data?.subEvents.length === 0 ? (
              <Row testID="attendee-sheet.no-sub-events" title="No sub-events" />
            ) : null}
          </Section>
        ) : (
          <Text className="px-6 font-body text-body text-textSecondary">
            Check-in not required.
          </Text>
        )}
        {canManuallyCheckIn(target) ? (
          IOS ? (
            <Section footer="Counts for every sub-event, past and future. Use it when GPS and the venue QR both fail. Their phone picks it up the next time it refreshes.">
              <Row
                testID="attendee-sheet.check-in-manually"
                title="Check in manually"
                action
                leading={<Icon name="check" className="text-accentText" />}
                onPress={confirmManualCheckIn}
                disabled={!ready}
              />
            </Section>
          ) : (
            <View className="gap-2 px-4">
              <Button
                testID="attendee-sheet.check-in-manually-2"
                label="Check in manually"
                icon="check"
                variant="tonal"
                onPress={confirmManualCheckIn}
                disabled={!ready}
              />
              <Text className="px-4 font-caption text-caption text-textSecondary">
                Counts for every sub-event, past and future. Use it when GPS and the venue QR both
                fail. Their phone picks it up the next time it refreshes.
              </Text>
            </View>
          )
        ) : null}
        {target.role === 'admin' ? (
          <Text className="px-6 font-body text-body text-textSecondary">
            The creator remains the Admin. Their role and access cannot be changed here.
          </Text>
        ) : (
          <>
            <View ref={roleField} collapsable={false}>
              {IOS ? (
                <Section footer="For someone who joined through the wrong link.">
                  <Row
                    testID="attendee-sheet.role"
                    title="Role"
                    value={roleLabel}
                    onPress={roleMenu}
                    disabled={!ready}
                    trailing={<Icon name="chevron-down" className="text-textMuted" size={16} />}
                  />
                </Section>
              ) : (
                <View className="gap-2 px-4">
                  <Pressable
                    testID="attendee-sheet.role"
                    accessibilityRole="button"
                    accessibilityLabel={'Role, ' + roleLabel}
                    accessibilityState={{ disabled: !ready }}
                    onPress={roleMenu}
                    disabled={!ready}
                    className="min-h-14 flex-row items-center gap-3 rounded-lg border border-borderStrong px-4 py-3">
                    <View className="flex-1 gap-1">
                      <Text className="font-caption text-caption text-textSecondary">Role</Text>
                      <Text className="font-body text-body text-textPrimary">{roleLabel}</Text>
                    </View>
                    <Icon name="chevron-down" className="text-textSecondary" size={16} />
                  </Pressable>
                  <Text className="px-4 font-caption text-caption text-textSecondary">
                    For someone who joined through the wrong link.
                  </Text>
                </View>
              )}
            </View>
            {IOS ? (
              <Section footer="Someone you remove can rejoin with a live invite. Someone you block cannot. Their photos stay in the album.">
                <Row
                  testID="attendee-sheet.remove-from-event"
                  title="Remove from event"
                  destructive
                  leading={<Icon name="user" className="text-danger" />}
                  onPress={() => confirm('remove')}
                  disabled={!ready}
                />
                <Row
                  testID="attendee-sheet.block"
                  title="Block"
                  destructive
                  leading={<Icon name="ban" className="text-danger" />}
                  onPress={() => confirm('block')}
                  disabled={!ready}
                />
              </Section>
            ) : (
              <View className="gap-2 px-4">
                <View className="flex-row gap-2">
                  {(['remove', 'block'] as const).map((kind) => (
                    <Pressable
                      testID={`attendee-sheet.${kind}`}
                      key={kind}
                      accessibilityRole="button"
                      accessibilityLabel={kind === 'remove' ? 'Remove from event' : 'Block'}
                      accessibilityState={{ disabled: !ready }}
                      disabled={!ready}
                      onPress={() => confirm(kind)}
                      className={
                        'min-h-14 flex-1 flex-row items-center justify-center gap-2 rounded-full border border-borderStrong px-3 ' +
                        (!ready ? 'opacity-50' : 'active:opacity-70')
                      }>
                      <Icon
                        name={kind === 'remove' ? 'user' : 'ban'}
                        className="text-danger"
                        size={20}
                      />
                      <Text className="font-body text-body text-danger">
                        {kind === 'remove' ? 'Remove' : 'Block'}
                      </Text>
                    </Pressable>
                  ))}
                </View>
                <Text className="px-4 font-caption text-caption text-textSecondary">
                  Someone you remove can rejoin with a live invite. Someone you block cannot. Their
                  photos stay in the album.
                </Text>
              </View>
            )}
            {busy ? (
              <ActivityIndicator
                accessibilityLabel="Updating attendee"
                className="text-textSecondary"
              />
            ) : !ready ? (
              <View className="gap-2 px-5">
                <Text className="font-caption text-caption text-textSecondary">
                  Connect and refresh before changing this attendee.
                </Text>
                <Button
                  testID="attendee-sheet.refresh-attendees"
                  label="Refresh attendees"
                  variant="secondary"
                  busy={query.isFetching}
                  onPress={() => void query.refetch()}
                />
              </View>
            ) : null}
          </>
        )}
      </ScrollView>
      <AnchoredMenu
        testID="attendee-sheet.guest"
        anchor={anchor}
        onClose={() => setAnchor(null)}
        matchAnchorWidth
        items={[
          { key: 'guest', label: 'Guest', disabled: !ready, onPress: () => chooseRole('guest') },
          {
            key: 'photographer',
            label: 'Photographer',
            disabled: !ready,
            onPress: () => chooseRole('photographer'),
          },
        ]}
      />
    </View>
  );
}
