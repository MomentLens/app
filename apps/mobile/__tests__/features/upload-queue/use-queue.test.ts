import { expect, it, jest } from '@jest/globals';
import { createElement } from 'react';
import { useQueue } from '@/features/upload-queue/use-queue';
import type { QueueItem } from '@/features/upload-queue/types';
import { catalogFlag } from '@/lib/catalog-flag';
import { renderer, type TestTree } from '../../../test-support/renderer';
let mockChanged: () => void;
const mockRead = jest.fn(async (): Promise<QueueItem[]> => []);
const mockUnsubscribe = jest.fn();
jest.mock('@/stores/auth', () => ({ useAuthStore: () => 'A' }));
jest.mock('@/features/catalog/queue', () => ({ catalogQueue: () => [{ id: 'catalog-item' }] }));
jest.mock('@/features/upload-queue/queue', () => ({
  getQueue: async () => ({
    listForEvent: mockRead,
    subscribe: (callback: () => void) => {
      mockChanged = callback;
      return mockUnsubscribe;
    },
  }),
}));
it('coalesces a notification burst during a read and discards its stale snapshot', async () => {
  let current: ReturnType<typeof useQueue>;
  function Probe() {
    current = useQueue('event');
    return null;
  }
  let tree: TestTree;
  await renderer.act(async () => {
    tree = renderer.create(createElement(Probe));
  });
  mockRead.mockClear();
  let release!: (rows: QueueItem[]) => void;
  mockRead.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const latest = [{ id: 'latest', state: 'uploaded' } as QueueItem];
  mockRead.mockResolvedValue(latest);
  await renderer.act(async () => {
    mockChanged();
    await Promise.resolve();
  });
  await renderer.act(async () => {
    for (let i = 0; i < 2000; i++) mockChanged();
    release([{ id: 'stale', state: 'uploaded' } as QueueItem]);
  });
  expect(mockRead).toHaveBeenCalledTimes(2);
  expect(current!.items).toBe(latest);
  await renderer.act(async () => tree.unmount());
  expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
});

it("negative: never reads this phone's own photos while the screen catalog is on", async () => {
  mockRead.mockClear();
  catalogFlag.active = true;
  let current: ReturnType<typeof useQueue>;
  function Probe() {
    current = useQueue('event');
    return null;
  }
  let tree: TestTree;
  await renderer.act(async () => {
    tree = renderer.create(createElement(Probe));
  });
  expect(current!.items).toEqual([{ id: 'catalog-item' }]);
  expect(mockRead).not.toHaveBeenCalled();
  await renderer.act(async () => tree.unmount());
  catalogFlag.active = false;
});
