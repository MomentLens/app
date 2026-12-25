import type { TextStyle } from 'react-native';

// Digits of one width, so times under each other line up. NativeWind compiles `tabular-nums` to
// nothing on a phone, so this is a style.
export const TIME: TextStyle = { fontVariant: ['tabular-nums'] };
