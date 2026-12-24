import { beforeEach, expect, it, jest } from '@jest/globals';
import { onlineManager } from '@tanstack/react-query';
import { AppState, type AppStateStatus } from 'react-native';

import { startMoveResume } from '@/features/my-media/move-runtime';
import { useAuthStore } from '@/stores/auth';

// When a move to Local Only that got no answer is tried again. What the resume does with it is
// move-published.test.ts.
const mockResume = jest.fn(async () => undefined);
jest.mock('@/features/my-media/move-published', () => ({ resumeMoves: () => mockResume() }));
jest.mock('@/features/capture/runtime', () => ({}));
jest.mock('@/features/upload-queue/queue', () => ({}));
jest.mock('@/features/upload-queue/files', () => ({}));
jest.mock('@/lib/api', () => ({}));
jest.mock('expo-file-system', () => ({}));
jest.mock('../../../modules/local-media', () => ({}));

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
let changeState!: (state: AppStateStatus) => void;

beforeEach(() => {
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
    changeState = listener;
    return { remove: () => undefined } as ReturnType<typeof AppState.addEventListener>;
  });
});

it('resumes at launch, for a new account, on reconnect and when the app is opened again', async () => {
  startMoveResume();
  await settle();
  expect(mockResume).toHaveBeenCalledTimes(1);
  useAuthStore.setState({ status: 'signedIn', userId: 'A' });
  await settle();
  expect(mockResume).toHaveBeenCalledTimes(2);
  onlineManager.setOnline(false);
  await settle();
  expect(mockResume).toHaveBeenCalledTimes(2);
  onlineManager.setOnline(true);
  await settle();
  expect(mockResume).toHaveBeenCalledTimes(3);
  changeState('background');
  changeState('active');
  await settle();
  expect(mockResume).toHaveBeenCalledTimes(4);
});
