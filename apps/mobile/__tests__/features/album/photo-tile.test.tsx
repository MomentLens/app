import { expect, it, jest } from '@jest/globals';
import { createElement } from 'react';

import { PhotoTile } from '@/features/album/photo-tile';
import { renderer, type TestNode, type TestTree } from '../../../test-support/renderer';

interface ImageProps {
  recyclingKey?: string;
  placeholder?: unknown;
  placeholderContentFit?: string;
}
const mockImage = jest.fn((_props: ImageProps) => null);
jest.mock('expo-image', () => ({
  Image: (props: ImageProps) => mockImage(props),
}));
jest.mock('@/components/ui/glyph', () => ({ GLYPH: { check: {} }, Glyph: () => null }));

// NativeWind wraps Pressable for className, so the tile's press target is found by its own prop.
function pressable(tree: { root: { findAll(test: (node: TestNode) => boolean): TestNode[] } }) {
  const [node] = tree.root.findAll((candidate) => candidate.props.delayLongPress !== undefined);
  if (!node) throw new Error('no pressable');
  return node.props;
}

const image = {
  url: 'https://signed.example/a.webp',
  cacheKey: 'a#v1',
  isOwnVariant: false,
  thumbhash: null,
};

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

  let tree!: TestTree;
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

// FlashList reuses a tile for another photo while the list flies past.
it('drops the old picture when the tile is reused, and when the photo is regenerated', async () => {
  const tile = (mediaId: string, cacheKey: string) =>
    createElement(PhotoTile, {
      mediaId,
      image: { ...image, cacheKey },
      onError: jest.fn(),
      onPress: jest.fn(),
      onToggle: jest.fn(),
      onLongPress: jest.fn(),
      selecting: false,
      selected: false,
    });
  const key = () => mockImage.mock.calls.at(-1)![0].recyclingKey;
  let tree!: TestTree;
  await renderer.act(() => {
    tree = renderer.create(tile('a', 'a#v1'));
  });
  expect(key()).toBe('a#v1');
  await renderer.act(() => tree.update(tile('b', 'b#v1')));
  expect(key()).toBe('b#v1');
  await renderer.act(() => tree.update(tile('b', 'b#v2')));
  expect(key()).toBe('b#v2');
  await renderer.act(() => tree.unmount());
});

// S-55: the tile draws the hash that came with its own photo, cropped as the photo is, and a reused
// tile never keeps the last photo's hash.
it('draws the thumbhash of the photo it holds, and nothing for a photo without one', async () => {
  const tile = (mediaId: string, thumbhash: string | null) =>
    createElement(PhotoTile, {
      mediaId,
      image: { ...image, cacheKey: `${mediaId}#v1`, thumbhash },
      onError: jest.fn(),
      onPress: jest.fn(),
      onToggle: jest.fn(),
      onLongPress: jest.fn(),
      selecting: false,
      selected: false,
    });
  const props = () => mockImage.mock.calls.at(-1)![0];
  let tree!: TestTree;
  await renderer.act(() => {
    tree = renderer.create(tile('a', 'hash-a'));
  });
  expect(props()).toMatchObject({
    placeholder: { thumbhash: 'hash-a' },
    placeholderContentFit: 'cover',
  });
  await renderer.act(() => tree.update(tile('b', 'hash-b')));
  expect(props().placeholder).toEqual({ thumbhash: 'hash-b' });
  await renderer.act(() => tree.update(tile('c', null)));
  expect(props().placeholder).toBeUndefined();
  await renderer.act(() => tree.unmount());
});
