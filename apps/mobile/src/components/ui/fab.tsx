import { GlassView, isLiquidGlassAvailable } from 'expo-glass-effect';
import { Platform, Pressable, View } from 'react-native';

import { Glyph, type GlyphName } from '@/components/ui/glyph';
import { Icon, type IconName } from '@/components/ui/icon';
import { useTokenColor } from '@/hooks/use-token-color';

type FabProps = {
  label: string;
  // The control's id for Maestro, the catalog and the bench, `<screen>.<control>` (D-198).
  testID: string;
  onPress: () => void;
  // Distance from the bottom of the screen's content area, so the caller can clear a tab bar that
  // lies over the content, as iOS's does.
  bottom: number;
  // A Lucide icon, or a platform glyph (SF Symbol, Material Symbol) such as the camera's.
} & ({ icon: IconName; glyph?: never } | { glyph: GlyphName; icon?: never });

const GLASS = Platform.OS === 'ios' && isLiquidGlassAvailable();

// Material 3's FAB on Android is a 56dp square with 16dp corners and a 24dp icon, 16dp in from the
// edge, at elevation level 3, with a ripple (D-112). iOS before 26 gets the same button as a circle with
// a soft shadow, the shape iOS apps use. iOS 26 draws it as a gold-tinted Liquid Glass circle, as
// My Media's camera button is; Create Event moves to the tab bar's button there (lib/platform.ts).
//
// The gold takes dark content in both modes, as the primary Button does, since white on it fails
// contrast.
export function Fab({ icon, glyph, label, testID, onPress, bottom }: FabProps) {
  const ripple = useTokenColor('textPrimary', 0.12);
  const accent = useTokenColor('accent');
  const content = glyph ? (
    <Glyph name={glyph} size={24} tone="scrim" />
  ) : (
    <Icon name={icon} size={24} className="text-textPrimary dark:text-background" />
  );
  if (GLASS)
    return (
      <Pressable
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={onPress}
        style={{ position: 'absolute', right: 16, bottom }}>
        <GlassView
          isInteractive
          tintColor={accent}
          style={{
            width: 56,
            height: 56,
            borderRadius: 28,
            alignItems: 'center',
            justifyContent: 'center',
          }}>
          {content}
        </GlassView>
      </Pressable>
    );
  return (
    <View
      style={{ bottom, elevation: Platform.OS === 'android' ? 6 : undefined }}
      className="absolute right-4 h-14 w-14 bg-accent android:rounded-2xl ios:rounded-full ios:shadow-lg">
      <Pressable
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={onPress}
        android_ripple={{ color: ripple, foreground: true }}
        className="flex-1 items-center justify-center overflow-hidden android:rounded-2xl ios:rounded-full ios:active:bg-accentPressed">
        {content}
      </Pressable>
    </View>
  );
}
