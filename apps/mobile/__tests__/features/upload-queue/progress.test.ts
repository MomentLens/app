import { afterEach, expect, it } from '@jest/globals';
import { createElement } from 'react';

import {
  uploadEnded,
  uploadProgressed,
  uploadStarted,
  useUploadPercent,
} from '@/features/upload-queue/progress';
import { renderer, type TestTree } from '../../../test-support/renderer';

let tree: TestTree;
const shown: (number | undefined)[] = [];
function Tile({ id }: { id: string }) {
  shown.push(useUploadPercent(id));
  return null;
}
const act = (action: () => void) => renderer.act(async () => action());
afterEach(async () => {
  await act(() => tree.unmount());
});

it('follows one photo in steps of five, and forgets it when the attempt ends', async () => {
  await act(() => {
    tree = renderer.create(createElement(Tile, { id: 'a' }));
  });
  await act(() => uploadStarted('a'));
  await act(() => uploadProgressed('a', 37, 1000));
  await act(() => uploadProgressed('a', 512, 1000));
  await act(() => uploadProgressed('a', 530, 1000));
  // Another photo's bytes redraw nothing here, and a phone that knows no total says nothing.
  await act(() => uploadProgressed('b', 900, 1000));
  await act(() => uploadProgressed('a', 900, -1));
  await act(() => uploadProgressed('a', 1000, 1000));
  await act(() => uploadEnded('a'));
  uploadEnded('b');
  expect(shown).toEqual([undefined, 0, 50, 100, undefined]);
});
