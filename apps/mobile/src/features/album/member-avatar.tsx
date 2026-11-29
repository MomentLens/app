import type { PresignedImage } from '@momentlens/shared-types';
import { Image } from 'expo-image';
import { Text, View } from 'react-native';

import { presignedSource } from '@/lib/images';

// Initials in a circle, or the member's event-scoped presigned photo when Do Not Publish allows it
// (D-35, D-129, D-183).
export function initials(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  const letters = parts.length > 1 ? [parts[0]!, parts[parts.length - 1]!] : parts;
  return letters.map((part) => Array.from(part)[0]!.toUpperCase()).join('');
}

export function MemberAvatar({
  name,
  avatar,
  size = 40,
}: {
  name: string;
  avatar?: PresignedImage | null;
  size?: number;
}) {
  return (
    <View
      style={{ width: size, height: size, borderRadius: size / 2 }}
      className="items-center justify-center overflow-hidden bg-surfaceMuted">
      {avatar ? (
        <Image
          source={presignedSource(avatar)}
          style={{ width: size, height: size }}
          contentFit="cover"
          accessibilityIgnoresInvertColors
        />
      ) : (
        <Text className="font-semibold text-fieldLabel text-textSecondary">{initials(name)}</Text>
      )}
    </View>
  );
}
