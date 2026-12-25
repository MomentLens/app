import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { Platform, useWindowDimensions } from 'react-native';

import { useTokenColor } from '@/hooks/use-token-color';

export type GlyphName = Extract<SymbolViewProps['name'], { ios?: unknown }>;

// The chrome's own glyphs, SF Symbols on iOS and Material Symbols on Android, for bars, sheets and
// menus (D-124). Content icons stay Lucide (icon.tsx), drawn the same on both.
export const GLYPH = {
  back: { ios: 'chevron.backward', android: 'arrow_back' },
  close: { ios: 'xmark', android: 'close' },
  check: { ios: 'checkmark', android: 'check' },
  add: { ios: 'plus', android: 'add' },
  join: { ios: 'ticket', android: 'confirmation_number' },
  edit: { ios: 'pencil', android: 'edit' },
  delay: { ios: 'timer', android: 'more_time' },
  directions: { ios: 'arrow.triangle.turn.up.right.diamond', android: 'directions' },
  photos: { ios: 'photo.on.rectangle', android: 'photo_library' },
  camera: { ios: 'camera', android: 'photo_camera' },
  location: { ios: 'location', android: 'my_location' },
  search: { ios: 'magnifyingglass', android: 'search' },
  chevron: { ios: 'chevron.forward', android: 'chevron_right' },
  logout: { ios: 'rectangle.portrait.and.arrow.right', android: 'logout' },
  archive: { ios: 'archivebox', android: 'archive' },
  trash: { ios: 'trash', android: 'delete' },
  qr: { ios: 'qrcode', android: 'qr_code_2' },
  clock: { ios: 'clock', android: 'schedule' },
  venue: { ios: 'mappin.and.ellipse', android: 'add_location_alt' },
  pin: { ios: 'mappin', android: 'location_on' },
  filter: { ios: 'line.3.horizontal.decrease', android: 'filter_list' },
  // The Manage hub's rows (spec §2.5.7).
  approvals: { ios: 'person.badge.clock', android: 'how_to_reg' },
  reviewQueue: { ios: 'tray', android: 'flag' },
  attendees: { ios: 'person.2', android: 'group' },
  invite: { ios: 'link', android: 'link' },
  subEvents: { ios: 'calendar', android: 'calendar_month' },
  settings: { ios: 'gearshape', android: 'settings' },
  // The album's state on Home, in Manage and in My Media's banner (D-161).
  albumOpen: { ios: 'lock.open', android: 'lock_open' },
  albumClosed: { ios: 'lock', android: 'lock' },
  // The single photo view's action bar, blur notice and self-visible marker (spec §2.5.6).
  flag: { ios: 'flag', android: 'flag' },
  flagged: { ios: 'flag.fill', android: 'flag' },
  blur: { ios: 'person.and.background.dotted', android: 'blur_on' },
  info: { ios: 'info.circle', android: 'info' },
  ownVariant: { ios: 'lock.fill', android: 'lock' },
  // Save and Share in the single photo view, and Save in Home's selection (S-28, design 18).
  save: { ios: 'tray.and.arrow.down', android: 'download' },
  share: { ios: 'square.and.arrow.up', android: 'share' },
  select: { ios: 'checkmark.circle', android: 'checklist' },
  // My Media's Move to Local Only and gallery Retry (S-30, design 19).
  localOnly: { ios: 'lock', android: 'lock' },
  retry: { ios: 'arrow.clockwise', android: 'refresh' },
} as const satisfies Record<string, GlyphName>;

interface GlyphProps {
  name: GlyphName;
  size?: number;
  // A color token from global.css, read as a native color so dark mode follows.
  tone?: string;
}

// Android draws a symbol as a character of a font, which grows with the phone's text size while the
// box around it does not, so at 200% it was cut off. expo-symbols has no switch for that, so the
// size it is given is divided by the scale Android is about to multiply it by.
export function drawnSize(size: number, fontScale: number, os: typeof Platform.OS): number {
  return os === 'android' && fontScale > 0 ? size / fontScale : size;
}

export function Glyph({ name, size = 24, tone = 'textPrimary' }: GlyphProps) {
  const tint = useTokenColor(tone);
  const { fontScale } = useWindowDimensions();
  return (
    <SymbolView
      name={name}
      size={drawnSize(size, fontScale, Platform.OS)}
      tintColor={tint}
      style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}
    />
  );
}
