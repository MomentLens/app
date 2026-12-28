import { beforeEach, expect, it, jest } from '@jest/globals';
import type { MediaImage } from '@momentlens/shared-types';
import { createElement, type ComponentProps } from 'react';

import { ZoomablePhoto } from '@/features/photo-viewer/zoomable-photo';
import { renderer, type TestTree } from '../../../test-support/renderer';

const mockImage = jest.fn((_props: Record<string, unknown>) => null);
jest.mock('expo-image', () => ({
  Image: (props: Record<string, unknown>) => mockImage(props),
}));
jest.mock('@/components/ui/glyph', () => ({ GLYPH: { ownVariant: {} }, Glyph: () => null }));
jest.mock('react-native-reanimated', () => {
  const { View } = jest.requireActual<typeof import('react-native')>('react-native');
  return { __esModule: true, default: { View }, useAnimatedStyle: () => ({}) };
});

type Props = ComponentProps<typeof ZoomablePhoto>;

const signed = (name: string): MediaImage => ({
  url: `https://signed.example/${name}`,
  cacheKey: `${name}#v1`,
  isOwnVariant: false,
  thumbhash: `hash-${name}`,
});

const value = { get: () => 0 };

async function show(image: MediaImage | undefined, placeholder: MediaImage | undefined) {
  const props = {
    slot: { index: 0, image, media: { id: 'a' }, imageError: false },
    viewport: { width: 400, height: 800 },
    natural: undefined,
    values: { pageX: value, current: value, scale: value, tx: value, ty: value },
    badgeTop: 0,
    placeholder,
    onLoadSize: jest.fn(),
    onImageError: jest.fn(),
    onRetry: jest.fn(),
  } as unknown as Props;
  let tree!: TestTree;
  await renderer.act(() => {
    tree = renderer.create(createElement(ZoomablePhoto, props));
  });
  const drawn = mockImage.mock.calls.at(-1)?.[0];
  await renderer.act(() => tree.unmount());
  return drawn;
}

beforeEach(() => {
  mockImage.mockClear();
});

// The album's thumbnail is sharper than the hash and usually on the phone already (S-55).
it('keeps the thumbnail ahead of the thumbhash under the full photo', async () => {
  expect(await show(signed('full'), signed('thumb'))).toMatchObject({
    placeholder: { uri: 'https://signed.example/thumb', cacheKey: 'thumb#v1' },
    placeholderContentFit: 'contain',
  });
});

it('draws the thumbhash under the full photo when there is no thumbnail', async () => {
  expect(await show(signed('full'), undefined)).toMatchObject({
    placeholder: { thumbhash: 'hash-full' },
    placeholderContentFit: 'contain',
  });
});

it('draws the thumbhash under the thumbnail while the full photo is being signed', async () => {
  expect(await show(undefined, signed('thumb'))).toMatchObject({
    source: { cacheKey: 'thumb#v1' },
    placeholder: { thumbhash: 'hash-thumb' },
    placeholderContentFit: 'contain',
  });
});
