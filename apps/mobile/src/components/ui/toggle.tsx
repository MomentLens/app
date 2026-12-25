import { Switch } from '@expo/ui';

import { TintedHost } from '@/components/ui/tinted-host';
import { toggleName } from '@/components/ui/toggle-name';

interface ToggleProps {
  value: boolean;
  onValueChange: (value: boolean) => void;
  accessibilityLabel: string;
  // The control's id for Maestro, the catalog and the bench, `<screen>.<control>` (D-198).
  testID: string;
  disabled?: boolean;
}

// Each platform's own switch through @expo/ui: SwiftUI's toggle on iOS and Material 3's switch on
// Android, gold in both modes (D-124). React Native's Switch drew AppCompat's thumb-over-track on
// Android.
export function Toggle({
  value,
  onValueChange,
  accessibilityLabel,
  testID,
  disabled = false,
}: ToggleProps) {
  return (
    <TintedHost
      testID={testID}
      matchContents
      accessibilityLabel={accessibilityLabel}
      className="text-accent">
      <Switch
        testID={`${testID}.switch`}
        value={value}
        onValueChange={onValueChange}
        disabled={disabled}
        modifiers={toggleName(accessibilityLabel)}
      />
    </TintedHost>
  );
}
