import type { MediaImage } from '@momentlens/shared-types';
import { Image } from 'expo-image';
import { memo } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { GLYPH, Glyph } from '@/components/ui/glyph';
import { BENCH_ENABLED, benchMarkOnce } from '@/lib/bench-marks';
import { presignedSource, thumbhashPlaceholder } from '@/lib/images';

interface PhotoTileProps {
  mediaId: string;
  image?: MediaImage;
  onError: (mediaId: string) => void;
  onPress: (mediaId: string) => void;
  // Home's selection for download (S-28, D-184). While it is on, a tap picks the photo instead of
  // opening it, and the tile carries a circle at its bottom-trailing corner.
  selecting: boolean;
  selected: boolean;
  onToggle: (mediaId: string) => void;
  onLongPress: (mediaId: string) => void;
}

// 300px WebP thumbnail, center-cropped to square on purpose (spec §4.13, D-105).
// Uniform square height allows FlashList v2 to compute content height without measuring (hb §16).
// The app caches under cacheKey ({objectKey}#v{variant_version}), never url (root invariant 2, D-86).
// A tile the serving endpoint left out never reaches here: sections.ts drops it (D-148).
// A tap opens the single photo view, where Blur a region now lives (spec §2.5.6, D-179). A long
// press starts a selection for Save, and a tap in that selection picks or unpicks the photo
// (spec §2.5.2, D-184).
export const PhotoTile = memo(function PhotoTile({
  mediaId,
  image,
  onError,
  onPress,
  selecting,
  selected,
  onToggle,
  onLongPress,
}: PhotoTileProps) {
  if (!image) {
    return <View className="aspect-square w-full bg-surfaceMuted" />;
  }

  return (
    <Pressable
      testID={`album.photo-${mediaId}`}
      onPress={() => (selecting ? onToggle(mediaId) : onPress(mediaId))}
      // Always set, selecting or not. Pressable skips onPress on the release after a long press only
      // while onLongPress is set, and the long press that starts a selection turns this tile into a
      // selecting one before the finger lifts. Without it the release toggles the photo back out.
      // While selecting, a press held past the delay toggles the photo, as a tap does. Pressable
      // fires onLongPress once per press, so the press that started the selection does not.
      onLongPress={() => (selecting ? onToggle(mediaId) : onLongPress(mediaId))}
      delayLongPress={350}
      accessibilityRole="button"
      accessibilityLabel="Event photo"
      accessibilityHint={
        selecting
          ? 'Adds the photo to what you save, or takes it out'
          : 'Opens the photo. Press and hold to select photos to save.'
      }
      accessibilityState={selecting ? { selected } : undefined}
      className="aspect-square w-full overflow-hidden bg-surfaceMuted active:opacity-80">
      <Image
        source={presignedSource(image)}
        placeholder={thumbhashPlaceholder(image)}
        placeholderContentFit="cover"
        // FlashList hands a scrolled-off tile to another photo. A new key clears the old picture at
        // once instead of keeping it until the new one loads. It carries `variant_version`, so a
        // regenerated photo clears the file from before the blur too (root invariant 2).
        recyclingKey={image.cacheKey}
        onError={() => onError(mediaId)}
        // The bench build's end of shutter to album (D-196). expo-image fires onDisplay when the
        // photo itself is drawn, from cache or the network, and never for a placeholder. Other
        // builds pass nothing, so the native view sends no event.
        onDisplay={BENCH_ENABLED ? () => benchMarkOnce('tile-shown', mediaId) : undefined}
        contentFit="cover"
        transition={150}
        accessibilityIgnoresInvertColors
        style={StyleSheet.absoluteFill}
      />
      {selecting ? (
        <View
          className={`absolute bottom-2 right-2 h-7 w-7 items-center justify-center rounded-full border-2 ${
            selected ? 'border-accent bg-accent' : 'border-onPhoto bg-scrim/30'
          }`}>
          {selected ? <Glyph name={GLYPH.check} size={14} tone="scrim" /> : null}
        </View>
      ) : null}
    </Pressable>
  );
});
