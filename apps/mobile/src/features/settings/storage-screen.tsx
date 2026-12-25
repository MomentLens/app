import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { ActivityIndicator, Alert, Platform, Text, View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Row, Section } from '@/components/ui/grouped';
import { byPlatform } from '@/lib/copy';
import { useAuthStore } from '@/stores/auth';

import { clearImageCache, formatBytes, measureStorage, type StorageBreakdown } from './storage';
import { SubScreenFrame } from './sub-screen-frame';

const IOS = Platform.OS === 'ios';

// Storage breakdown and cache clearing (spec §4.19, D-140, D-183). Shows Image Cache and Local
// Only & Upload Queue files (binary app size omitted per D-183).
export function StorageScreen() {
  const userId = useAuthStore((state) => state.userId);
  const [breakdown, setBreakdown] = useState<StorageBreakdown | null>(null);
  const [clearing, setClearing] = useState(false);

  const refresh = useCallback(async () => {
    const measured = await measureStorage(userId);
    setBreakdown(measured);
  }, [userId]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  async function clearCache() {
    setClearing(true);
    try {
      await clearImageCache();
      await refresh();
    } catch {
      Alert.alert('Could not clear the image cache. Try again.');
    } finally {
      setClearing(false);
    }
  }

  function confirmClear() {
    Alert.alert(
      byPlatform('Clear Image Cache?', 'Clear image cache?'),
      'Photos download again when you open them. Your Local Only photos and photos waiting to upload stay.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: byPlatform('Clear Cache', 'Clear cache'), onPress: () => void clearCache() },
      ],
    );
  }

  const total = breakdown?.totalBytes ?? 0;
  const cacheFlex = total > 0 && breakdown ? Math.max(breakdown.imageCacheBytes, total * 0.04) : 1;
  const localFlex = total > 0 && breakdown ? Math.max(breakdown.localFilesBytes, total * 0.04) : 1;
  const hasCache = breakdown !== null && breakdown.imageCacheBytes > 0;
  const hasLocal = breakdown !== null && breakdown.localFilesBytes > 0;

  return (
    <SubScreenFrame title="Storage">
      <View className="gap-3 ios:px-5 android:px-4">
        <View className="flex-row items-baseline justify-between">
          <Text className="font-h1 text-h1 text-textPrimary">
            {breakdown ? formatBytes(breakdown.totalBytes) : ' '}
          </Text>
          <Text className="font-bodySecondary text-bodySecondary text-textSecondary">
            on this phone
          </Text>
        </View>
        <View className="h-3 flex-row gap-0.5 overflow-hidden rounded-full bg-surfaceMuted">
          {hasCache ? <View style={{ flex: cacheFlex }} className="bg-accent" /> : null}
          {hasLocal ? <View style={{ flex: localFlex }} className="bg-accentText" /> : null}
        </View>
      </View>

      <Section>
        <Row
          testID="storage.image-cache"
          leading={<View className="h-3 w-3 rounded-full bg-accent" />}
          leadingWidth={16}
          title={byPlatform('Image Cache', 'Image cache')}
          value={breakdown ? formatBytes(breakdown.imageCacheBytes) : undefined}
          trailing={breakdown === null ? <ActivityIndicator /> : undefined}
        />
        <Row
          testID="storage.local-only-and-upload"
          leading={<View className="h-3 w-3 rounded-full bg-accentText" />}
          leadingWidth={16}
          title={byPlatform('Local Only & Upload Queue', 'Local only and upload queue')}
          value={breakdown ? formatBytes(breakdown.localFilesBytes) : undefined}
          trailing={breakdown === null ? <ActivityIndicator /> : undefined}
        />
      </Section>

      {IOS ? (
        <Section footer="Photos download again when you open them. Your Local Only photos and photos waiting to upload stay.">
          <Row
            testID="storage.clear-cache-row"
            title={
              clearing
                ? byPlatform('Clearing Image Cache', 'Clearing image cache')
                : byPlatform('Clear Image Cache', 'Clear image cache')
            }
            action
            center
            disabled={clearing || breakdown === null}
            onPress={confirmClear}
          />
        </Section>
      ) : (
        <View className="gap-2 px-4">
          <Button
            testID="storage.clear-cache"
            label={clearing ? 'Clearing image cache' : 'Clear image cache'}
            variant="tonal"
            busy={clearing}
            disabled={breakdown === null}
            onPress={confirmClear}
          />
          <Text className="px-4 font-caption text-caption text-textSecondary">
            Photos download again when you open them. Your local only photos and photos waiting to
            upload stay.
          </Text>
        </View>
      )}
    </SubScreenFrame>
  );
}
