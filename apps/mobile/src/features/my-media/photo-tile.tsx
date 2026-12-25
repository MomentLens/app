import { Image } from 'expo-image';
import { Link } from 'expo-router';
import { useRef } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  Text,
  View,
  type ViewInstance,
} from 'react-native';
import type { MenuAnchor, MenuItem } from '@/components/ui/anchored-menu';
import { Glyph } from '@/components/ui/glyph';
import { Icon } from '@/components/ui/icon';
import { useUploadPercent } from '@/features/upload-queue/progress';
import { tileStatus, type MyMediaItem } from './sections';

// One photo in My Media. A tap opens it full screen, every tile alike (D-160). A long press offers
// the actions this photo allows: UIKit's context menu on iOS, Material 3's anchored menu on Android
// (D-127, design 19).
export function PhotoTile({
  item,
  eventId,
  actions,
  onMenu,
}: {
  item: MyMediaItem;
  eventId: string;
  actions: readonly MenuItem[];
  onMenu: (anchor: MenuAnchor) => void;
}) {
  const ref = useRef<ViewInstance>(null);
  const percent = useUploadPercent(item.id);
  const status = tileStatus(item, percent);
  const href = {
    pathname: '/my-media/[eventId]/[itemId]',
    params: { eventId, itemId: item.id },
  } as const;
  const tile = (
    <Pressable
      testID={`my-media.item-${item.id}`}
      ref={ref}
      style={{ flex: 1, aspectRatio: 1 }}
      accessibilityRole="button"
      accessibilityLabel={`Photo, ${status.label}`}
      accessibilityHint="Opens the photo."
      accessibilityActions={actions.map((action) => ({ name: action.key, label: action.label }))}
      onAccessibilityAction={(event) =>
        actions.find((action) => action.key === event.nativeEvent.actionName)?.onPress()
      }
      onLongPress={
        Platform.OS !== 'ios' && actions.length
          ? () =>
              ref.current?.measureInWindow((x, y, width, height) => onMenu({ x, y, width, height }))
          : undefined
      }
      className="overflow-hidden bg-surfaceMuted">
      <Image
        source={{ uri: item.thumbnailUri }}
        cachePolicy="none"
        contentFit="cover"
        recyclingKey={`${item.userId}/${item.id}`}
        style={{ width: '100%', height: '100%' }}
      />
      {status.kind === 'reason' ? (
        <View className="absolute bottom-0 left-0 right-0 bg-scrim/75 px-2 py-2">
          <Text className="font-caption text-caption text-onPhoto">{status.label}</Text>
        </View>
      ) : status.kind === 'percent' ? (
        <View className="absolute bottom-2 right-2 min-h-7 min-w-7 items-center justify-center rounded-full border border-onPhoto/60 bg-scrim/60 px-2">
          <Text className="font-caption text-caption text-onPhoto">{percent}%</Text>
        </View>
      ) : (
        <View
          className={`absolute bottom-2 right-2 h-7 w-7 items-center justify-center rounded-full border border-onPhoto/60 ${status.kind === 'check' ? 'bg-success' : 'bg-scrim/60'}`}>
          {status.kind === 'spinner' ? (
            <ActivityIndicator size="small" className="text-onPhoto" />
          ) : status.kind === 'phone' ? (
            <Glyph name={{ ios: 'iphone', android: 'smartphone' }} size={17} tone="onPhoto" />
          ) : (
            <Icon
              name={status.kind === 'check' ? 'check' : 'clock'}
              size={17}
              className="text-onPhoto"
            />
          )}
        </View>
      )}
    </Pressable>
  );
  // No Link.Preview: with one, expo-router preloads the viewer as the menu opens and opens it when
  // the preview is tapped, which a long press for Delete should not do.
  if (Platform.OS !== 'ios' || !actions.length) {
    return (
      <Link href={href} asChild>
        {tile}
      </Link>
    );
  }
  return (
    <Link href={href} asChild>
      <Link.Trigger>{tile}</Link.Trigger>
      <Link.Menu>
        {actions.map((action) => (
          <Link.MenuAction
            key={action.key}
            title={action.label}
            subtitle={action.detail}
            icon={action.glyph?.ios}
            destructive={action.destructive}
            onPress={action.onPress}
          />
        ))}
      </Link.Menu>
    </Link>
  );
}
