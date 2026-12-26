import { Pressable } from 'react-native';

import { Glyph, type GlyphName } from '@/components/ui/glyph';
import { useTokenColor } from '@/hooks/use-token-color';

// Material 3's 48dp icon button for a top app bar, with a round ripple (D-125).
export function BarIconButton({
  glyph,
  label,
  testID,
  onPress,
  disabled = false,
}: {
  glyph: GlyphName;
  label: string;
  testID: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  const ripple = useTokenColor('textPrimary', 0.12);
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      android_ripple={{ color: ripple, borderless: true, radius: 24 }}
      className={`h-[48px] w-[48px] items-center justify-center ${disabled ? 'opacity-40' : ''}`}>
      <Glyph name={glyph} size={24} tone="textPrimary" />
    </Pressable>
  );
}
