import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createElement, useEffect } from 'react';
import { Alert } from 'react-native';

import { leaveQuestion, useBlurLeave } from '@/features/blur-regions/use-blur-leave';
import type { PendingRegion } from '@/features/blur-regions/use-blur-regions';
import { renderer, type TestTree } from '../../../test-support/renderer';

// The navigator's block on the way out: what Android's Back runs into.
let mockBlocked = false;
let mockBack: () => void = () => undefined;
jest.mock('expo-router/react-navigation', () => ({
  usePreventRemove: (blocked: boolean, onBlocked: () => void) => {
    mockBlocked = blocked;
    mockBack = onBlocked;
  },
}));
jest.mock('@/features/blur-regions/use-blur-regions', () => ({}));

const saving: PendingRegion = {
  id: 'a',
  rect: { x: 0, y: 0, width: 0.1, height: 0.1 },
  failed: false,
};
const failed: PendingRegion = { ...saving, id: 'b', failed: true };

const close = jest.fn(() => {
  // A close the navigator would still refuse is a bug.
  if (mockBlocked) throw new Error('closed while the way out was blocked');
});
let tree: TestTree | undefined;
let state: ReturnType<typeof useBlurLeave>;
function Probe({ pending, stopped }: { pending: PendingRegion[]; stopped: boolean }) {
  const current = useBlurLeave(pending, stopped, close);
  useEffect(() => {
    state = current;
  });
  return null;
}
const show = (pending: PendingRegion[], stopped = false) =>
  renderer.act(async () => {
    const element = createElement(Probe, { pending, stopped });
    if (tree) tree.update(element);
    else tree = renderer.create(element);
  });
const press = (action: () => void) => renderer.act(async () => action());
const answer = (label: string) =>
  press(() => {
    const buttons = jest.mocked(Alert.alert).mock.calls.at(-1)![2]!;
    buttons.find((button) => button.text === label)!.onPress!();
  });

beforeEach(() => {
  jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  close.mockClear();
});
afterEach(async () => {
  await renderer.act(async () => tree?.unmount());
  tree = undefined;
  jest.restoreAllMocks();
});

describe('leaving Blur an Area', () => {
  it('closes at once with nothing pending', async () => {
    await show([]);
    expect(mockBlocked).toBe(false);
    await press(() => state.leave());
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each(['Done', 'Back'])('%s waits for a blur that is saving, then closes', async (way) => {
    await show([saving]);
    expect(mockBlocked).toBe(true);
    await press(way === 'Done' ? () => state.leave() : () => mockBack());
    expect(state.waiting).toBe(true);
    expect(close).not.toHaveBeenCalled();
    expect(Alert.alert).not.toHaveBeenCalled();
    await show([]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('asks when the blur it waited for fails, and Stay keeps the screen', async () => {
    await show([saving]);
    await press(() => state.leave());
    await show([{ ...saving, failed: true }]);
    expect(Alert.alert).toHaveBeenCalledTimes(1);
    await answer('Stay');
    expect(close).not.toHaveBeenCalled();
    expect(state.waiting).toBe(false);
  });

  it('Back asks about a failed blur, and Leave closes', async () => {
    await show([failed]);
    await press(() => mockBack());
    await answer('Leave');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('asks on a second press, so a slow save never traps anyone', async () => {
    await show([saving]);
    await press(() => state.leave());
    await press(() => state.leave());
    expect(Alert.alert).toHaveBeenCalledTimes(1);
    await answer('Leave');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('does not close when the API dropped the blur because the photo is gone', async () => {
    await show([saving]);
    await press(() => state.leave());
    await show([], true);
    expect(close).not.toHaveBeenCalled();
    await press(() => state.leave());
    expect(close).toHaveBeenCalledTimes(1);
  });
});

it('names how many blurs are at stake, and whether they can still arrive', () => {
  expect(leaveQuestion([])).toBeNull();
  expect(leaveQuestion([failed])?.title).toBe('One blur was not saved');
  expect(leaveQuestion([failed, failed])?.title).toBe('2 blurs were not saved');
  expect(leaveQuestion([failed, saving])).toEqual({
    title: '2 blurs are not saved yet',
    message: 'If you leave now, these areas may stay visible to everyone.',
  });
});
