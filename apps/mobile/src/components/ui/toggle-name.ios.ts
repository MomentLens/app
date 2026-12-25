import type { Switch } from '@expo/ui';
import { accessibilityLabel } from '@expo/ui/swift-ui/modifiers';
import type { ComponentProps } from 'react';

// SwiftUI's toggle is its own accessibility element, so VoiceOver never reads the host's label.
export function toggleName(label: string): ComponentProps<typeof Switch>['modifiers'] {
  return [accessibilityLabel(label)];
}
