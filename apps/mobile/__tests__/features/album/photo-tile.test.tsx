import { expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { createElement, type ReactElement } from 'react';

import { PhotoTile } from '@/features/album/photo-tile';

jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('@/components/ui/glyph', () => ({ GLYPH: { check: {} }, Glyph: () => null }));

interface Instance {
  props: Record<string, unknown>;
}
interface Renderer {
  act(action: () => Promise<void> | void): Promise<void>;
  create(element: ReactElement): {
    root: { findAll(test: (node: Instance) => boolean): Instance[] };
    update(element: ReactElement): void;
    unmount(): void;
  };
}
const renderer = jest.requireActual<Renderer>(
  createRequire(require.resolve('jest-expo/package.json')).resolve('react-test-renderer'),
);

// NativeWind wraps Pressable for className, so the tile's press target is found by its own prop.
function pressable(tree: { root: { findAll(test: (node: Instance) => boolean): Instance[] } }) {
  const [node] = tree.root.findAll((candidate) => candidate.props.delayLongPress !== undefined);
  if (!node) throw new Error('no pressable');
  return node.props;
}

const image = { url: 'https://signed.example/a.webp', cacheKey: 'a#v1', isOwnVariant: false };

// The long press that starts a selection turns the same tile into a selecting one while the finger
// is still down. React Native's Pressable skips onPress on release only while onLongPress is set,
// so a tile that drops it would toggle the photo straight back out (S-28, D-184).
it('keeps a long-press handler while selecting, and a held press there toggles the photo', async () => {
  const onPress = jest.fn();
  const onToggle = jest.fn();
  const onLongPress = jest.fn();
  const tile = (selecting: boolean) =>
    createElement(PhotoTile, {
      mediaId: 'a',
      image,
      onError: jest.fn(),
      onPress,
      onToggle,
      onLongPress,
      selecting,
      selected: selecting,
    });

  let tree!: ReturnType<Renderer['create']>;
  await renderer.act(() => {
    tree = renderer.create(tile(false));
  });
  (pressable(tree).onLongPress as () => void)();
  expect(onLongPress).toHaveBeenCalledWith('a');

  await renderer.act(() => tree.update(tile(true)));
  expect(typeof pressable(tree).onLongPress).toBe('function');
  // A press held past the delay while selecting picks or unpicks the photo, as a tap does, and
  // starts nothing new.
  (pressable(tree).onLongPress as () => void)();
  expect(onLongPress).toHaveBeenCalledTimes(1);
  expect(onToggle).toHaveBeenCalledWith('a');
  expect(onPress).not.toHaveBeenCalled();
  await renderer.act(() => tree.unmount());
});
