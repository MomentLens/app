import type { PresignedImage } from '@momentlens/shared-types';
import type { ReactNode } from 'react';
import { Pressable, Text, View } from 'react-native';

import { MemberAvatar } from './member-avatar';

interface ActiveFilterPillProps {
  label: string;
  // A named person or uploader gets their avatar at the pill's start (16-event-home-album/02).
  avatarName?: string;
  avatar?: PresignedImage | null;
  onClear: () => void;
}

// One pill per active People or Uploader filter, above the grid, each with its own "×" (spec
// §2.5.2, D-176). They stack with the sub-event chip. The row is the platform's full touch height,
// with the pill drawn shorter behind it, so the "×" is a full-size target.
export function ActiveFilterPill({ label, avatarName, avatar, onClear }: ActiveFilterPillProps) {
  return (
    <View
      className={`min-h-11 flex-row items-center android:min-h-[48px] ${avatarName ? 'pl-1.5' : 'pl-3'}`}>
      <View className="absolute inset-x-0 inset-y-1 rounded-full border border-border bg-surfaceElevated" />
      {avatarName ? (
        <View className="mr-2">
          <MemberAvatar name={avatarName} avatar={avatar} size={24} />
        </View>
      ) : null}
      <Text className="shrink font-body text-caption text-textPrimary" numberOfLines={1}>
        {label}
      </Text>
      <Pressable
        testID="album.clear-filter"
        accessibilityRole="button"
        accessibilityLabel={`Clear filter: ${label}`}
        onPress={onClear}
        className="w-11 items-center justify-center self-stretch android:w-[48px]">
        <View className="h-4 w-4 items-center justify-center rounded-full bg-textSecondary/20">
          <Text className="text-[10px] font-bold text-textPrimary">✕</Text>
        </View>
      </Pressable>
    </View>
  );
}

// The row the pills sit in, under the chip row. Two pills wrap onto a second line on a narrow
// phone rather than run off the edge.
export function ActiveFilterPills({ children }: { children: ReactNode }) {
  return <View className="flex-row flex-wrap gap-x-2 px-4 pb-1">{children}</View>;
}
