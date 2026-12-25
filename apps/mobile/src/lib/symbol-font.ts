import regular from 'expo-symbols/androidWeights/regular';

// The font Android's glyphs are drawn from. Loaded with the app's own fonts, under the launch
// animation, so the first screen has its icons at once. expo-symbols would load it when the first
// glyph mounts, and draw nothing until then. It is the same file under the same name, so
// expo-symbols finds it loaded.
export const SYMBOL_FONT: Record<string, typeof regular.font> = { [regular.name]: regular.font };
