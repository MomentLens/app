import { Modal, Pressable, Text, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Glyph, type GlyphName } from '@/components/ui/glyph';
import { useTokenColor } from '@/hooks/use-token-color';

export interface MenuItem {
  key: string;
  label: string;
  // A second line under the label, for an item whose effect the label alone does not say.
  detail?: string;
  // A leading icon. Items in a choice menu leave it out, and the chosen one shows a check.
  glyph?: GlyphName;
  onPress: () => void;
  destructive?: boolean;
  disabled?: boolean;
}

// Where the long-pressed element sits on screen, from measureInWindow.
export interface MenuAnchor {
  x: number;
  y: number;
  width: number;
  height: number;
}

const WIDTH = 220;
const ITEM = 48;
const ITEM_WITH_DETAIL = 64;
const itemHeight = (item: MenuItem) => (item.detail ? ITEM_WITH_DETAIL : ITEM);
const PAD = 8;

interface AnchoredMenuProps {
  // The menu's `<screen>` prefix (D-198): each item is `<id>.<item key>`, and the scrim that
  // closes it `<id>.close`.
  testID: string;
  anchor: MenuAnchor | null;
  items: readonly MenuItem[];
  onClose: () => void;
  // An exposed dropdown's menu, which takes the field's width under it rather than sitting at the
  // end of a row.
  matchAnchorWidth?: boolean;
}

// Material 3's menu on Android, opened by a long press on a list row and anchored to it: 48dp
// items with a leading icon on the container tone, under the row or above it when the row sits
// low on the screen (D-127). iOS gets UIKit's context menu instead (expo-router's Link.Menu). A
// select field's menu opens the same way, the field's width (D-124).
export function AnchoredMenu({
  testID,
  anchor,
  items,
  onClose,
  matchAnchorWidth = false,
}: AnchoredMenuProps) {
  const window = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const ripple = useTokenColor('textPrimary', 0.12);
  if (anchor === null) return null;

  const height = items.reduce((sum, item) => sum + itemHeight(item), 0) + PAD * 2;
  // A row's menu overlaps the row's foot; a field's opens just clear of its outline.
  const below = matchAnchorWidth ? anchor.y + anchor.height + 4 : anchor.y + anchor.height - 8;
  const fitsBelow = below + height < window.height - insets.bottom - 96;
  const top = fitsBelow ? below : Math.max(insets.top + 8, anchor.y - height + 8);
  const width = matchAnchorWidth ? anchor.width : WIDTH;
  // Ends at the anchor's right edge, kept 12dp inside the screen on both sides. An anchor narrower
  // than the menu, such as a grid tile in the left column, would otherwise push it off the left.
  const left = matchAnchorWidth
    ? anchor.x
    : Math.max(12, Math.min(anchor.x + anchor.width - WIDTH - 12, window.width - WIDTH - 12));

  return (
    <Modal
      transparent
      visible
      animationType="fade"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}>
      <Pressable
        testID={`${testID}.close`}
        accessibilityLabel="Close the menu"
        onPress={onClose}
        style={{ flex: 1 }}>
        <View
          accessibilityRole="menu"
          style={{ position: 'absolute', top, left, width, elevation: 3 }}
          className="rounded-xl bg-surfaceContainer py-2">
          {items.map((item) => (
            <Pressable
              key={item.key}
              testID={`${testID}.${item.key}`}
              accessibilityRole="menuitem"
              accessibilityState={{ disabled: item.disabled }}
              disabled={item.disabled}
              android_ripple={{ color: ripple }}
              onPress={() => {
                onClose();
                item.onPress();
              }}
              style={{ height: itemHeight(item) }}
              className={`flex-row items-center gap-3 px-3 ${item.disabled ? 'opacity-40' : ''}`}>
              {item.glyph ? (
                <Glyph
                  name={item.glyph}
                  size={24}
                  tone={item.destructive ? 'danger' : 'textSecondary'}
                />
              ) : (
                <View className="w-6" />
              )}
              <View className="flex-1">
                <Text
                  className={`font-fieldLabel text-fieldLabel ${item.destructive ? 'text-danger' : 'text-textPrimary'}`}>
                  {item.label}
                </Text>
                {item.detail ? (
                  <Text className="font-caption text-caption text-textSecondary">
                    {item.detail}
                  </Text>
                ) : null}
              </View>
            </Pressable>
          ))}
        </View>
      </Pressable>
    </Modal>
  );
}
