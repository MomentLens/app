import { currentSubEvent, type SubEvent } from '@momentlens/shared-types';
import { Redirect, useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  Platform,
  RefreshControl,
  Text,
  ToastAndroid,
  View,
} from 'react-native';

import { GLYPH } from '@/components/ui/glyph';
import type { BarAction } from '@/components/ui/large-title-screen.types';
import { useEventId } from '@/features/event-shell/event-id';
import { EventTabScreen } from '@/features/event-shell/event-tab-screen';
import { tabHref } from '@/features/event-shell/tabs';
import { useEvent } from '@/features/event-shell/use-event';
import { formatEventDates } from '@/features/events/format';
import { ActiveFilterPill, ActiveFilterPills } from '@/features/album/active-filter-pill';
import { AlbumBanner, DeletedEventBanner } from '@/features/album/album-banner';
import { AlbumGrid } from '@/features/album/album-grid';
import {
  AlbumLoadFailed,
  AllEmpty,
  PeopleEmpty,
  SubEventEmpty,
  UploaderEmpty,
} from '@/features/album/empty-states';
import { MoreSubEventsSheet } from '@/features/album/more-sub-events-sheet';
import { isPreEvent as beforeFirstStart, nextCountdownChange } from '@/features/album/pre-event';
import { PreEventView } from '@/features/album/pre-event-view';
import { ReconnectingLine } from '@/features/album/reconnecting-line';
import { buildAlbumListItems } from '@/features/album/sections';
import { SELECTION_BAR_CLEARANCE, SelectionBar } from '@/features/album/selection-bar';
import { useSelection } from '@/features/album/selection-store';
import { SubEventChips } from '@/features/album/sub-event-chips';
import { peopleParams, useEventFilters, type PeopleFilter } from '@/features/album/filter-store';
import { UploaderSheet } from '@/features/album/uploader-sheet';
import { useAlbum, usePeople, useUploaders } from '@/features/album/use-album';
import { useThumbnailMap } from '@/features/album/use-album-images';
import { SAVE_LIMIT, SAVE_LIMIT_MESSAGE, canSaveShare } from '@/features/download/model';
import { useSavePhotos } from '@/features/download/use-download';
import { photoRouteParams } from '@/features/photo-viewer/model';
import { nextStatusChange } from '@/features/schedule/schedule';
import { useSubEvents } from '@/features/schedule/use-sub-events';
import { useNow } from '@/hooks/use-now';
import { BENCH_ENABLED } from '@/lib/bench-marks';
import { BenchScreenMark } from '@/lib/bench-screen-mark';
import { byPlatform } from '@/lib/copy';
import { queryClient } from '@/lib/query-client';

const EMPTY_SCHEDULE: SubEvent[] = [];
const IOS = Platform.OS === 'ios';

// Home, a Guest's and the Admin's landing tab: the album and its filters in one screen (spec §2.5.2).
// A Photographer is redirected to My Media (spec §4.10, D-118).
export default function HomeRoute() {
  return (
    <>
      {BENCH_ENABLED && <BenchScreenMark screen="home" />}
      <HomeTab />
    </>
  );
}

function HomeTab() {
  const eventId = useEventId();
  const { subEventId: initialSubEventId } = useLocalSearchParams<{
    id: string;
    subEventId?: string;
  }>();

  const eventQuery = useEvent(eventId);
  const event = eventQuery.data?.event;

  // A Photographer never reaches Home (spec §4.10, D-118)
  if (event && event.role === 'photographer') {
    return <Redirect href={tabHref(eventId, 'media')} />;
  }

  return <HomeContent eventId={eventId} initialSubEventId={initialSubEventId} />;
}

function HomeContent({
  eventId,
  initialSubEventId,
}: {
  eventId: string;
  initialSubEventId?: string;
}) {
  const router = useRouter();
  const eventQuery = useEvent(eventId);
  const event = eventQuery.data?.event;
  const scheduleQuery = useSubEvents(eventId);
  const subEvents = scheduleQuery.data?.subEvents ?? EMPTY_SCHEDULE;

  // Before the first start the countdown moves too, at local midnight and on the day by the hour.
  const nextChange = useCallback(
    (at: Date) => {
      const status = nextStatusChange(subEvents, at);
      const first = subEvents[0];
      if (first === undefined || !beforeFirstStart(subEvents, at)) return status;
      const countdown = nextCountdownChange(new Date(first.startsAt), at);
      return status === null || countdown < status ? countdown : status;
    },
    [subEvents],
  );
  const now = useNow(nextChange);
  const liveSubEvent = currentSubEvent(subEvents, now);

  // Active filters
  const [selectedSubEventId, setSelectedSubEventId] = useState<string | null>(
    initialSubEventId ?? null,
  );
  // People and Uploader live in the filter store, because the Recognized Faces strip sets the
  // People filter from another screen (spec §2.5.6).
  const {
    owner,
    people,
    uploader: selectedUploader,
    setPeople,
    setUploader: setSelectedUploader,
  } = useEventFilters(eventId);
  const selectedUploaderId = selectedUploader?.id;
  const identityFilters = useMemo(
    () => ({ uploaderId: selectedUploaderId, ...peopleParams(people, owner) }),
    [selectedUploaderId, people, owner],
  );

  // A tap on a tile opens the single photo view over the same filters, People included, so its
  // pager follows the grid (spec §2.5.6).
  const openPhoto = useCallback(
    (mediaId: string) =>
      router.push({
        pathname: '/photo/[eventId]/[mediaId]',
        params: photoRouteParams(eventId, mediaId, {
          subEventId: selectedSubEventId ?? undefined,
          ...identityFilters,
        }),
      }),
    [router, eventId, selectedSubEventId, identityFilters],
  );

  // Sheets
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  const [moreSheetOpen, setMoreSheetOpen] = useState(false);

  // Album query
  const albumQuery = useAlbum(eventId, {
    subEventId: selectedSubEventId ?? undefined,
    ...identityFilters,
  });
  // Home needs this list for one avatar, on the pill of an active uploader filter. The filter sheet
  // loads its own, so no open of the album and no live update asks for it otherwise.
  const uploadersQuery = useUploaders(eventId, selectedUploader !== undefined);
  const peopleQuery = usePeople(eventId, people?.kind === 'person');
  const personAvatar =
    people?.kind === 'person'
      ? (peopleQuery.data?.people.find((item) => item.userId === people.userId)?.avatar ?? null)
      : undefined;
  const uploaderAvatar = selectedUploader
    ? (uploadersQuery.data?.uploaders.find((item) => item.userId === selectedUploader.id)?.avatar ??
      null)
    : undefined;

  const [pulling, setPulling] = useState(false);

  // Flatten media items across loaded pages
  const allMedia = useMemo(
    () => albumQuery.data?.pages.flatMap((page) => page.media) ?? [],
    [albumQuery.data?.pages],
  );

  // Extract section counts from first page
  const sectionCountsMap = useMemo(() => {
    const counts: Record<string, number> = {};
    const firstPageCounts = albumQuery.data?.pages[0]?.sectionCounts;
    if (firstPageCounts) {
      for (const item of firstPageCounts) {
        counts[item.subEventId] = item.count;
      }
    }
    return counts;
  }, [albumQuery.data?.pages]);

  const totalPhotosCount = useMemo(() => {
    if (Object.keys(sectionCountsMap).length > 0) {
      return Object.values(sectionCountsMap).reduce((sum, n) => sum + n, 0);
    }
    return allMedia.length;
  }, [sectionCountsMap, allMedia.length]);

  // Pre-event check: shown until the first sub-event starts, unless deleted (D-138, D-148, D-185)
  const deleted = event?.deletedAt !== null && event?.deletedAt !== undefined;
  const isPreEvent = !deleted && beforeFirstStart(subEvents, now);

  // Thumbnails for every loaded photo, signed in batches of 50 (D-148).
  const thumbnails = useThumbnailMap(eventId, allMedia);

  // Build flattened items for FlashList v2
  const { items, stickyIndices, unknownSubEvent } = useMemo(
    () =>
      buildAlbumListItems(
        allMedia,
        subEvents,
        sectionCountsMap,
        liveSubEvent?.id ?? null,
        thumbnails.omitted,
      ),
    [allMedia, subEvents, sectionCountsMap, liveSubEvent?.id, thumbnails.omitted],
  );

  // A photo filed under a sub-event this phone has not loaded yet, one an Admin just added, has
  // no section to sit in. Fetch the schedule once each time that starts happening.
  const refetchSchedule = scheduleQuery.refetch;
  useEffect(() => {
    if (unknownSubEvent) void refetchSchedule();
  }, [unknownSubEvent, refetchSchedule]);

  // Selection for Save (spec §2.5.2, spec §4.15, D-184). Select in the header or a long-press on
  // a tile starts it; a Photographer never reaches Home, and the role check covers a role change
  // that has not redirected yet.
  const selection = useSelection(eventId);
  const canSave = event ? canSaveShare(event.role) : false;
  const selectedSet = useMemo(() => new Set(selection.ids), [selection.ids]);
  const saving = useSavePhotos(eventId);
  const {
    selecting,
    stop: stopSelecting,
    keep: keepSelected,
    toggle: toggleSelected,
    start: startSelecting,
  } = selection;

  // A photo that leaves what the grid shows, deleted or filtered out, leaves the selection, so Save
  // takes only what is on screen (D-148). Only a settled album answers that: while a new filter
  // loads, there is no data and nothing is dropped.
  const albumSettled = albumQuery.data !== undefined && !albumQuery.isPlaceholderData;
  useEffect(() => {
    if (!selecting || !albumSettled) return;
    const shown = new Set<string>();
    for (const item of items) if (item.type === 'media') shown.add(item.media.id);
    keepSelected(shown);
  }, [selecting, albumSettled, items, keepSelected]);

  // At the cap the iOS bar says so for as long as it lasts (D-184); Android has no bar, so a refused
  // tap shows the same words in a toast.
  const refuseOverLimit = useCallback(() => {
    if (!IOS) ToastAndroid.show(SAVE_LIMIT_MESSAGE, ToastAndroid.SHORT);
  }, []);

  const togglePhoto = useCallback(
    (mediaId: string) => {
      if (toggleSelected(mediaId) === 'full') refuseOverLimit();
    },
    [toggleSelected, refuseOverLimit],
  );
  const startWith = useCallback(
    (mediaId: string) => {
      if (canSave) startSelecting(mediaId);
    },
    [canSave, startSelecting],
  );
  const selectAll = () => {
    const shown = items.flatMap((item) => (item.type === 'media' ? [item.media.id] : []));
    const missing = shown.filter((id) => !selectedSet.has(id)).length;
    selection.selectAll(shown);
    if (selectedSet.size + missing > SAVE_LIMIT) refuseOverLimit();
  };
  const saveSelected = async () => {
    const result = await saving.save(selection.ids);
    // Lost access: the shell takes over. Done: the gallery has what saved, and any Try Again is
    // offered by the alert, so the grid goes back to browsing.
    if (result?.status === 'done' || result?.status === 'lost') stopSelecting();
  };

  // Android's back button leaves the selection before it leaves the screen (Material 3).
  useEffect(() => {
    if (!selecting || IOS) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      stopSelecting();
      return true;
    });
    return () => sub.remove();
  }, [selecting, stopSelecting]);

  // Leaving Home, for another tab or out of the event, ends the selection, so coming back opens the
  // album, not a selection left from earlier. A selection cannot open a photo, because a tap picks
  // it, so nothing that keeps Home in the stack blurs it here.
  useFocusEffect(useCallback(() => () => stopSelecting(), [stopSelecting]));

  // A role change to Photographer mid-selection ends it.
  useEffect(() => {
    if (selecting && event && !canSave) stopSelecting();
  }, [selecting, event, canSave, stopSelecting]);

  const refresh = async () => {
    if (pulling) return;
    setPulling(true);
    await Promise.allSettled([
      albumQuery.refetch(),
      queryClient.invalidateQueries({ queryKey: ['media-images', eventId, 'thumbnail'] }),
      scheduleQuery.refetch(),
      uploadersQuery.refetch(),
    ]);
    setPulling(false);
  };

  const selectedSubEvent = useMemo(
    () => subEvents.find((s) => s.id === selectedSubEventId),
    [subEvents, selectedSubEventId],
  );

  // Subtitle under event name
  const subtitle = useMemo(() => {
    if (isPreEvent) {
      if (!event) return undefined;
      return `${formatEventDates(new Date(event.startsAt), new Date(event.endsAt))}`;
    }
    const photos = `${totalPhotosCount} ${totalPhotosCount === 1 ? 'photo' : 'photos'}`;
    return !deleted && liveSubEvent ? `${liveSubEvent.name} is live · ${photos}` : photos;
  }, [isPreEvent, deleted, event, liveSubEvent, totalPhotosCount]);

  if (isPreEvent && event) {
    return (
      <EventTabScreen
        refreshControl={<RefreshControl refreshing={pulling} onRefresh={() => void refresh()} />}>
        <View className="px-5 pb-4 android:px-4">
          <Text className="font-bodySecondary text-bodySecondary text-textSecondary">
            {subtitle}
          </Text>
        </View>
        {/* The album is closed at creation, so the Admin opens it here before the first start. */}
        <AlbumBanner eventId={eventId} role={event.role} />
        <PreEventView event={event} subEvents={subEvents} now={now} />
      </EventTabScreen>
    );
  }

  const filterAction: BarAction = {
    testID: 'event-home.filter',
    key: 'filter',
    label: 'Filter',
    glyph: GLYPH.filter,
    onPress: () => setFilterSheetOpen(true),
  };
  const busy = saving.progress !== null;
  const count = selection.count;

  // Browsing: Select, for a Guest and the Admin whenever the grid shows (D-184), then Filter.
  // Selecting, after design 16: on iOS, Select All leading, the count as the title and Done
  // trailing, with Save in the floating bar; on Android, a close button, the count, then Select
  // all and Save in the bar as Material 3's contextual top bar. Share is one photo, from the single
  // photo view only (D-184), so neither selection offers it.
  const browseActions: BarAction[] = canSave
    ? [
        {
          key: 'select',
          testID: 'event-home.select',
          label: 'Select',
          text: 'Select',
          glyph: GLYPH.select,
          disabled: !items.some((item) => item.type === 'media'),
          onPress: () => startSelecting(),
        },
        filterAction,
      ]
    : [filterAction];
  const selectActions: BarAction[] = IOS
    ? [
        {
          key: 'done',
          testID: 'event-home.done',
          label: 'Done',
          text: 'Done',
          onPress: stopSelecting,
          disabled: busy,
        },
      ]
    : [
        {
          key: 'select-all',
          testID: 'event-home.select-all',
          label: 'Select all',
          glyph: GLYPH.select,
          onPress: selectAll,
          disabled: busy,
        },
        {
          key: 'save',
          testID: 'event-home.save',
          label: 'Save',
          glyph: GLYPH.save,
          onPress: () => void saveSelected(),
          disabled: busy || count === 0,
        },
      ];
  const selectLeading: BarAction = IOS
    ? {
        key: 'select-all',
        testID: 'event-home.select-all',
        label: 'Select All',
        text: 'Select All',
        onPress: selectAll,
        disabled: busy,
      }
    : {
        key: 'cancel',
        testID: 'event-home.cancel',
        label: 'Cancel selection',
        glyph: GLYPH.close,
        onPress: stopSelecting,
      };
  const selectTitle = busy
    ? `Saving ${saving.progress?.done ?? 0} of ${saving.progress?.total ?? count}`
    : IOS
      ? count === 0
        ? 'Select Items'
        : `${count} Selected`
      : `${count} selected`;

  return (
    <>
      <EventTabScreen
        actions={selecting ? selectActions : browseActions}
        // A selection changes only the bar. Everything under it stays where it was, so the tile
        // under the finger that started the selection does not move.
        {...(selecting ? { title: selectTitle, leading: selectLeading, hideAvatar: true } : {})}
        bottomInset={selecting && IOS ? SELECTION_BAR_CLEARANCE : undefined}
        overlay={
          selecting && IOS ? (
            <SelectionBar
              count={count}
              saving={saving.progress}
              limitReached={count >= SAVE_LIMIT}
              onSave={() => void saveSelected()}
            />
          ) : undefined
        }
        renderList={({ scroll, header }) => (
          <AlbumGrid
            scroll={scroll}
            refreshing={pulling}
            onRefresh={() => void refresh()}
            onImageError={thumbnails.retry}
            onPressPhoto={openPhoto}
            selecting={selecting}
            selected={selectedSet}
            onTogglePhoto={togglePhoto}
            onLongPressPhoto={startWith}
            items={items}
            images={thumbnails.images}
            stickyIndices={stickyIndices}
            isFetchingNextPage={albumQuery.isFetchingNextPage}
            onEndReached={() => {
              if (albumQuery.hasNextPage && !albumQuery.isFetchingNextPage) {
                void albumQuery.fetchNextPage();
              }
            }}
            header={
              <View>
                {header}
                {/* Subtitle with live status and count */}
                <View className="flex-row items-center gap-1.5 px-5 pb-1 android:px-4">
                  {!deleted && liveSubEvent ? (
                    <View accessibilityLabel="Live" className="h-2 w-2 rounded-full bg-danger" />
                  ) : null}
                  <Text className="font-bodySecondary text-bodySecondary text-textSecondary">
                    {subtitle}
                  </Text>
                </View>

                {/* The album-state or deleted-event banner, under the status (spec §2.5.2, D-161,
                    D-185). A selection keeps it and the line above, unlike design 16, so the grid
                    does not jump. */}
                <ReconnectingLine eventId={eventId} />
                {event?.deletedAt ? (
                  <DeletedEventBanner deletedAt={event.deletedAt} />
                ) : event ? (
                  <AlbumBanner eventId={eventId} role={event.role} />
                ) : null}

                {/* Sub-event chips row */}
                <SubEventChips
                  subEvents={subEvents}
                  selectedId={selectedSubEventId}
                  liveSubEventId={liveSubEvent?.id ?? null}
                  onSelect={setSelectedSubEventId}
                  onOpenMore={() => setMoreSheetOpen(true)}
                />

                {/* One pill per active identity filter, each shown for as long as it applies */}
                {people || selectedUploader ? (
                  <ActiveFilterPills>
                    {people ? (
                      <ActiveFilterPill
                        label={peopleLabel(people)}
                        avatarName={people.kind === 'person' ? people.name : undefined}
                        avatar={personAvatar}
                        onClear={() => setPeople(undefined)}
                      />
                    ) : null}
                    {selectedUploader ? (
                      <ActiveFilterPill
                        label={`Uploader: ${selectedUploader.name}`}
                        avatarName={selectedUploader.name}
                        avatar={uploaderAvatar}
                        onClear={() => setSelectedUploader(undefined)}
                      />
                    ) : null}
                  </ActiveFilterPills>
                ) : null}
              </View>
            }
            ListEmptyComponent={
              (albumQuery.isError && !albumQuery.data) ||
              (scheduleQuery.isError && !scheduleQuery.data) ? (
                <AlbumLoadFailed retrying={pulling} onRetry={() => void refresh()} />
              ) : albumQuery.isPending || scheduleQuery.isPending ? (
                <View className="py-20 items-center justify-center">
                  <ActivityIndicator className="text-textSecondary" />
                </View>
              ) : people ? (
                <PeopleEmpty
                  name={
                    people.kind === 'me'
                      ? null
                      : people.kind === 'person'
                        ? people.name
                        : 'this person'
                  }
                />
              ) : selectedUploader ? (
                <UploaderEmpty uploaderName={selectedUploader.name} />
              ) : selectedSubEvent ? (
                <SubEventEmpty subEventName={selectedSubEvent.name} />
              ) : (
                <AllEmpty />
              )
            }
          />
        )}
      />

      {/* Filter / Uploader sheet */}
      <UploaderSheet
        eventId={eventId}
        eventName={event?.name ?? 'this event'}
        isOpen={filterSheetOpen}
        people={people}
        selectedUploaderId={selectedUploaderId}
        onSelectPeople={setPeople}
        onSelect={setSelectedUploader}
        onClose={() => setFilterSheetOpen(false)}
      />

      {/* More sub-events sheet */}
      <MoreSubEventsSheet
        eventId={eventId}
        subEvents={subEvents}
        albumCounts={selectedSubEventId === null && albumQuery.data ? sectionCountsMap : null}
        identityFilters={identityFilters}
        now={now}
        selectedId={selectedSubEventId}
        liveSubEventId={liveSubEvent?.id ?? null}
        isOpen={moreSheetOpen}
        onSelect={setSelectedSubEventId}
        onClose={() => setMoreSheetOpen(false)}
      />
    </>
  );
}

// The People pill's words. Find My Photos and an Unknown cluster have no name to show.
function peopleLabel(people: PeopleFilter): string {
  switch (people.kind) {
    case 'me':
      return byPlatform('Your Photos', 'Your photos');
    case 'person':
      return people.name;
    case 'unknown':
      return 'Unknown';
  }
}
