import type { Switch } from '@expo/ui';
import type { ComponentProps } from 'react';

// Android reads the name from the host view around the switch (toggle.tsx).
export function toggleName(_label: string): ComponentProps<typeof Switch>['modifiers'] {
  return undefined;
}
