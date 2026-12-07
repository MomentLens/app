import { Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Button } from '@/components/ui/button';
import { SAVE_LIMIT_MESSAGE, photoCountLabel } from '@/features/download/model';
import { BottomTabInset } from '@/lib/platform';

// Room under the grid for the bar, so the last row scrolls clear of it.
export const SELECTION_BAR_CLEARANCE = 88;

// Home's Save bar while it is selecting photos (S-28, design 16's 08-selecting-to-save on iOS).
// The count sits at the leading end and Save at the trailing one; the bar floats over the grid,
// above the tab bar, as the design draws it. Android puts Save in the bar's header instead.
export function SelectionBar({
  count,
  saving,
  limitReached,
  onSave,
}: {
  count: number;
  // How far a save has got, so a long batch says it is working. Null when nothing is running.
  saving: { done: number; total: number } | null;
  limitReached: boolean;
  onSave: () => void;
}) {
  const insets = useSafeAreaInsets();
  return (
    <View
      pointerEvents="box-none"
      className="absolute left-4 right-4 gap-2"
      style={{ bottom: insets.bottom + BottomTabInset + 12 }}>
      {limitReached && saving === null ? (
        <Text
          accessibilityLiveRegion="polite"
          className="text-center font-caption text-caption text-textSecondary">
          {SAVE_LIMIT_MESSAGE}
        </Text>
      ) : null}
      <View className="flex-row items-center gap-3 rounded-full bg-surface px-5 py-2 ios:shadow-lg">
        <Text
          accessibilityLiveRegion="polite"
          className="flex-1 font-bodySecondary text-bodySecondary text-textPrimary">
          {saving ? `Saving ${saving.done} of ${saving.total}…` : photoCountLabel(count)}
        </Text>
        <Button
          testID="selection-bar.save"
          label="Save"
          size="small"
          busy={saving !== null}
          disabled={count === 0}
          onPress={onSave}
        />
      </View>
    </View>
  );
}
