import type { ReactElement, ReactNode } from 'react';
import type { RefreshControlProps } from 'react-native';
import type { ScrollHandlerProcessed } from 'react-native-reanimated';

import type { GlyphName } from '@/components/ui/glyph';

export interface BarAction {
  key: string;
  // What a screen reader says, and the button's text when it has no glyph.
  label: string;
  // `<screen>.<control>` (D-198). Android's bar draws it. iOS draws the bar natively, and a
  // native bar item takes no testID, so Maestro taps it there by its label.
  testID: string;
  glyph?: GlyphName;
  // A word iOS shows on the glass instead of the glyph, such as "Join". Android keeps the glyph.
  text?: string;
  onPress: () => void;
  disabled?: boolean;
}

export interface LargeTitleScreenProps {
  title: string;
  // A line under the large title, such as an event's dates and the caller's role.
  subtitle?: string;
  back?: { label: string; testID: string; onPress: () => void };
  // Drawn at the bar's leading end in place of the back button, such as Home's Select All while
  // it is selecting photos to save (S-28, D-184).
  leading?: BarAction;
  actions?: BarAction[];
  // Drawn at the bar's trailing end after the actions, such as the avatar S-29 adds.
  trailing?: ReactElement;
  refreshControl?: ReactElement<RefreshControlProps>;
  // Space under the content, to clear a floating button.
  bottomInset?: number;
  // Drawn over the content after the scroll view, such as a FAB. iOS collapses the large title only
  // when the scroll view is the screen's first view, so nothing may wrap it.
  overlay?: ReactNode;
  // Classes for the scroll view's content, under the title.
  contentClassName?: string;
  // Draws the screen's own list in place of the scroll view, such as My Media's FlashList, which
  // recycles rows a scroll view would keep. `children` and `refreshControl` are then unused.
  renderList?: (list: LargeTitleList) => ReactNode;
  children?: ReactNode;
}

// What `renderList` gets from the frame.
export interface LargeTitleList {
  // Spread onto the list. On Android `onScroll` collapses the title, so the list must be a
  // Reanimated component. On iOS UIKit collapses it through the content inset.
  scroll: {
    onScroll?: ScrollHandlerProcessed<Record<string, unknown>>;
    scrollEventThrottle?: number;
    contentInsetAdjustmentBehavior?: 'automatic';
    contentContainerStyle: { paddingBottom: number };
  };
  // The list's first element: the large title and subtitle on Android, the subtitle on iOS.
  header: ReactNode;
}
