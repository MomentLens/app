import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { createElement } from 'react';

import { MyMediaViewer } from '@/features/my-media/viewer';
import { renderer, type TestTree } from '../../../test-support/renderer';

const mockQueue = { items: [] as object[], loading: false, error: false, reload: jest.fn() };
const mockCaptures = { drafts: [], loaded: true, error: false, reload: jest.fn() };
jest.mock('expo-router', () => ({ useRouter: () => ({ canGoBack: () => true, back: jest.fn() }) }));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('expo-status-bar', () => ({ StatusBar: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
jest.mock('@tanstack/react-query', () => ({ useQuery: () => ({ isPending: true }) }));
jest.mock('@/components/ui/glass-button', () => ({ GlassButton: () => null }));
jest.mock('@/components/ui/glyph', () => ({ GLYPH: {}, Glyph: () => null }));
jest.mock('@/features/capture/runtime', () => ({ useCaptureDrafts: () => mockCaptures }));
jest.mock('@/features/event-shell/tabs', () => ({}));
jest.mock('@/features/schedule/use-sub-events', () => ({
  useSubEvents: () => ({ data: { subEvents: [{ id: 'sub', name: 'Mehndi' }] } }),
}));
jest.mock('@/features/upload-queue/queue', () => ({
  getQueue: async () => ({ stateOf: async () => 'queued' }),
}));
jest.mock('@/features/upload-queue/use-queue', () => ({ useQueue: () => mockQueue }));
jest.mock('@/lib/api', () => ({}));
jest.mock('@/lib/images', () => ({}));
jest.mock('@/stores/auth', () => ({
  useAuthStore: (select: (state: { userId: string }) => unknown) => select({ userId: 'A' }),
}));

let tree: TestTree;
async function open(): Promise<string> {
  await renderer.act(async () => {
    tree = renderer.create(createElement(MyMediaViewer, { eventId: 'event', itemId: 'item' }));
  });
  return JSON.stringify(tree.toJSON());
}
beforeEach(() => {
  Object.assign(mockQueue, { items: [], loading: false, error: false });
  mockQueue.reload.mockClear();
});
afterEach(async () => {
  await renderer.act(async () => tree.unmount());
});

it('says the photos could not be read instead of loading for ever, and tries again', async () => {
  mockQueue.error = true;
  expect(await open()).toContain('could not be read');
  const [retry] = tree.root.findAll((node) => node.props.testID === 'my-media-viewer.try-again');
  await renderer.act(async () => (retry!.props.onPress as () => void)());
  expect(mockQueue.reload).toHaveBeenCalledTimes(1);
});

it('names no removed sub-event while the photo is still being read', async () => {
  mockQueue.loading = true;
  expect(await open()).not.toContain('Removed sub-event');
});

it('names the sub-event of a photo, or says it was removed', async () => {
  const photo = {
    id: 'item',
    subEventId: 'sub',
    state: 'queued',
    photoUri: 'a',
    thumbnailUri: 'b',
  };
  mockQueue.items = [photo];
  expect(await open()).toContain('Mehndi');
  await renderer.act(async () => tree.unmount());
  mockQueue.items = [{ ...photo, subEventId: 'gone' }];
  expect(await open()).toContain('Removed sub-event');
});
