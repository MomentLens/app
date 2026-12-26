import { useQuery } from '@tanstack/react-query';
import { Image } from 'expo-image';
import { useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { GlassButton } from '@/components/ui/glass-button';
import { GLYPH, Glyph } from '@/components/ui/glyph';
import { useCaptureDrafts } from '@/features/capture/runtime';
import { tabHref } from '@/features/event-shell/tabs';
import { useSubEvents } from '@/features/schedule/use-sub-events';
import { getQueue } from '@/features/upload-queue/queue';
import { useQueue } from '@/features/upload-queue/use-queue';
import { getMediaImages } from '@/lib/api';
import { useAuthStore } from '@/stores/auth';

import { remoteImage, tileStatus, viewerSource, type MyMediaItem } from './sections';

const IOS = Platform.OS === 'ios';
// The top bar's height under the status bar, as S-22's single photo view draws it.
const BAR = 64;
// A presigned URL lives an hour (D-148). The viewer signs again well before that.
const RENEW_AFTER = 45 * 60 * 1000;

// My Media's full-screen viewer for one photo of this account (D-160): fitted to the screen, with
// no swipe and no pinch-zoom. A file on the phone opens directly, with no shared image cache. A
// photo still processing shows its 300px thumbnail with "Processing" until it is published. A
// published photo opens through the image-serving endpoint, cached under the key it returns.
export function MyMediaViewer({ eventId, itemId }: { eventId: string; itemId: string }) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const userId = useAuthStore((state) => state.userId);
  // The account the viewer opened for, fixed at mount. Any change closes it (spec §4.1).
  const [owner] = useState(userId);
  const queue = useQueue(eventId);
  const captures = useCaptureDrafts(owner, eventId);
  const schedule = useSubEvents(eventId);

  const item: MyMediaItem | undefined =
    queue.items.find((row) => row.id === itemId) ??
    captures.drafts.find((draft) => draft.id === itemId);
  const loaded = !queue.loading && captures.loaded;
  const unreadable = item === undefined && (queue.error || captures.error);
  const accountChanged = userId !== owner;
  // Deleted, or gone after a status read, while the viewer was open.
  const missing = loaded && !queue.error && !captures.error && item === undefined;

  function close() {
    if (router.canGoBack()) router.back();
    else router.replace(tabHref(eventId, 'media'));
  }
  useEffect(() => {
    if (accountChanged) close();
    // close() reads only the router and the event id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountChanged]);
  // The two lists reload apart, so a draft handed to the queue can be missing from both for one
  // render. The queue database decides, since the handoff writes the queue row and the journal change in
  // one transaction.
  useEffect(() => {
    if (!missing || owner === null) return undefined;
    let active = true;
    void getQueue()
      .then((store) => store.stateOf(owner, itemId))
      .then((state) => {
        if (active && state === null) close();
      })
      .catch(() => {
        if (active) close();
      });
    return () => {
      active = false;
    };
    // close() reads only the router and the event id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [missing, owner, itemId]);

  const source = item && !accountChanged ? viewerSource(item) : undefined;
  const mediaId = source?.kind === 'remote' ? source.mediaId : null;
  const served = useQuery({
    queryKey: ['my-media-image', owner, eventId, mediaId],
    queryFn: async ({ signal }) => {
      const { images } = await getMediaImages(
        eventId,
        { mediaIds: [mediaId!], size: 'display' },
        signal,
        owner ?? undefined,
      );
      const key = Object.keys(images).find((id) => id.toLowerCase() === mediaId!.toLowerCase());
      return key === undefined ? null : (images[key] ?? null);
    },
    enabled: mediaId !== null && owner !== null,
    // Signed on each open, so a regeneration since the last one shows its new file (root
    // invariant 2).
    staleTime: 0,
    gcTime: 0,
    refetchInterval: RENEW_AFTER,
    retry: 1,
  });

  const subEvent = item
    ? schedule.data?.subEvents.find((sub) => sub.id === item.subEventId)
    : undefined;
  // Until the photo is read nobody knows which sub-event it belongs to.
  const title = subEvent?.name ?? (item && schedule.data ? 'Removed sub-event' : '');
  const status = item ? tileStatus(item).label : '';

  let body: React.ReactNode;
  if (unreadable) {
    body = (
      <LoadFailed
        title="The photos on this phone could not be read"
        detail="They are still here. Try again, or restart the app."
        onRetry={() => {
          queue.reload();
          captures.reload();
        }}
      />
    );
  } else if (!source) {
    body = <ActivityIndicator className="text-onPhoto" />;
  } else if (source.kind !== 'remote') {
    body = (
      <Image
        source={{ uri: source.uri }}
        cachePolicy="none"
        contentFit="contain"
        recyclingKey={`${owner}/${itemId}`}
        accessibilityLabel={`Photo, ${status}`}
        style={{ width: '100%', height: '100%' }}
      />
    );
  } else if (served.data) {
    body = (
      <Image
        source={remoteImage(served.data)}
        placeholder={{ uri: source.placeholder }}
        placeholderContentFit="contain"
        contentFit="contain"
        recyclingKey={`${owner}/${itemId}`}
        accessibilityLabel="Photo, Published"
        style={{ width: '100%', height: '100%' }}
      />
    );
  } else if (served.isPending) {
    body = (
      <Image
        source={{ uri: source.placeholder }}
        cachePolicy="none"
        contentFit="contain"
        style={{ width: '100%', height: '100%' }}
      />
    );
  } else {
    body = (
      <LoadFailed
        title={
          served.data === null ? 'This photo is no longer in the album' : 'Could not load the photo'
        }
        detail={
          served.data === null
            ? 'It may have been deleted.'
            : 'Check your connection and try again.'
        }
        onRetry={served.data === null ? undefined : () => void served.refetch()}
      />
    );
  }

  return (
    <View className="flex-1 bg-scrim">
      <StatusBar style="light" />
      <View
        className="flex-1 items-center justify-center"
        style={{ paddingTop: insets.top + BAR, paddingBottom: insets.bottom }}>
        {body}
      </View>
      {source?.kind === 'processing' ? (
        <View
          accessibilityLiveRegion="polite"
          className="absolute self-center flex-row items-center gap-2 rounded-full bg-scrim/80 px-4 py-2"
          style={{ bottom: insets.bottom + 24 }}>
          <ActivityIndicator size="small" className="text-onPhoto" />
          <Text className="font-bodySecondary text-bodySecondary text-onPhoto">Processing</Text>
        </View>
      ) : null}
      <View
        className="absolute left-0 right-0 top-0 bg-scrim/80"
        style={{ paddingTop: insets.top }}>
        <View className="flex-row items-center gap-3 px-4 android:pl-1" style={{ height: BAR }}>
          <CloseButton onPress={close} />
          <View className={`flex-1 ${IOS ? 'items-center' : ''}`}>
            <Text
              accessibilityRole="header"
              numberOfLines={1}
              className="font-h2 text-h2 text-onPhoto">
              {title}
            </Text>
            <Text numberOfLines={1} className="font-caption text-caption text-onPhoto/70">
              {status}
            </Text>
          </View>
          {/* Balances the close button, so the iOS title sits in the middle. */}
          <View className="h-11 w-11" />
        </View>
      </View>
    </View>
  );
}

function LoadFailed({
  title,
  detail,
  onRetry,
}: {
  title: string;
  detail: string;
  onRetry?: () => void;
}) {
  return (
    <View className="gap-4 px-8">
      <Text className="font-h2 text-h2 text-onPhoto">{title}</Text>
      <Text className="font-body text-body text-onPhoto/80">{detail}</Text>
      {onRetry ? (
        <Pressable
          testID="my-media-viewer.try-again"
          accessibilityRole="button"
          accessibilityLabel="Try Again"
          onPress={onRetry}
          className="ios:min-h-[50px] android:min-h-14 items-center justify-center self-start rounded-full bg-accent px-6 active:opacity-70">
          <Text className="font-buttonLabel text-buttonLabel text-scrim">Try Again</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function CloseButton({ onPress }: { onPress: () => void }) {
  if (IOS) {
    return (
      <GlassButton testID="viewer.close" label="Close" onPress={onPress}>
        <Glyph name={GLYPH.close} size={20} tone="onPhoto" />
      </GlassButton>
    );
  }
  return (
    <Pressable
      testID="my-media-viewer.back"
      accessibilityRole="button"
      accessibilityLabel="Back"
      onPress={onPress}
      className="h-[48px] w-[48px] items-center justify-center rounded-full active:bg-onPhoto/10">
      <Glyph name={GLYPH.back} tone="onPhoto" />
    </Pressable>
  );
}
