import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createElement, type ReactElement } from 'react';
import { Alert, AppState, BackHandler, Platform, type AppStateStatus } from 'react-native';
import { ViewfinderScreen } from '@/features/capture/viewfinder-screen';
import { discardCameraPhoto } from '@/features/capture/runtime';
import { renderer, type TestTree } from '../../../test-support/renderer';

const mockTake = jest.fn(async () => ({ uri: 'file:///photo.jpg', width: 4000, height: 3000 }));
const mockSizes = jest.fn(async () => ['4000x3000']);
const mockPermission = jest.fn(async () => true);
const mockDismiss = jest.fn();
const mockPersist = jest.fn(async () => undefined);
const mockEvent = { event: { id: 'event' } };
const mockSchedule = {
  subEvents: [{ id: 'sub', startsAt: '2026-10-10T00:00:00Z', endsAt: '2026-10-11T00:00:00Z' }],
};

const mockMounts = { count: 0 };
// The camera renders as a host 'Camera' element, and its ref gets the two native methods the
// screen calls, once per mount, as the native view would.
jest.mock('expo-camera', () => {
  const react = jest.requireActual<typeof import('react')>('react');
  return {
    CameraView: ({ ref, ...props }: { ref?: import('react').Ref<unknown> }) => {
      react.useImperativeHandle(ref, () => {
        mockMounts.count++;
        return { getAvailablePictureSizesAsync: mockSizes, takePictureAsync: mockTake };
      }, []);
      return react.createElement('Camera', props);
    },
    useCameraPermissions: () => [{ granted: true }, jest.fn()],
  };
});
jest.mock('expo-device', () => ({ isDevice: true }));
jest.mock('expo-router', () => ({
  useRouter: () => ({ dismissTo: mockDismiss }),
  useFocusEffect: (callback: () => void) => {
    jest.requireActual<typeof import('react')>('react').useEffect(callback, [callback]);
  },
}));
jest.mock('expo-status-bar', () => ({ StatusBar: () => null }));
jest.mock('react-native-worklets', () => ({ scheduleOnRN: jest.fn() }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
jest.mock('react-native-gesture-handler', () => ({
  GestureDetector: ({ children }: { children: unknown }) => children,
  Gesture: {
    Pan: () => {
      const gesture = {
        activeOffsetX: () => gesture,
        failOffsetY: () => gesture,
        onEnd: () => gesture,
      };
      return gesture;
    },
  },
}));
jest.mock('../../../modules/local-media', () => ({ cameraStillSize: jest.fn() }));
jest.mock('@/components/ui/glyph', () => ({ Glyph: () => null }));
jest.mock('@/features/capture/viewfinder', () => ({
  __esModule: true,
  default: (props: { preview: unknown }) =>
    jest
      .requireActual<typeof import('react')>('react')
      .createElement('Viewfinder', props, props.preview as ReactElement),
}));
jest.mock('@/features/event-shell/use-event', () => ({
  useEvent: () => ({ data: mockEvent }),
  lostAccess: () => false,
  eventQueryKey: () => ['event'],
}));
jest.mock('@/features/schedule/use-sub-events', () => ({
  useSubEvents: () => ({ data: mockSchedule }),
  subEventsQueryKey: () => ['schedule'],
}));
jest.mock('@/hooks/use-now', () => ({ useNow: () => new Date('2026-10-10T01:00:00Z') }));
jest.mock('@/stores/auth', () => ({
  useAuthStore: Object.assign(
    (select: (state: { userId: string }) => unknown) => select({ userId: 'A' }),
    { getState: () => ({ userId: 'A' }) },
  ),
}));
jest.mock('@/lib/query-client', () => ({
  queryClient: {
    getQueryData: (key: string[]) => (key[0] === 'event' ? mockEvent : mockSchedule),
    getQueryState: () => ({}),
  },
}));
jest.mock('@/features/capture/runtime', () => ({
  hasLocalNotice: () => true,
  readStartingMode: () => 'public',
  rememberLocalNotice: jest.fn(),
  discardCameraPhoto: jest.fn(),
  getCaptures: async () => ({ thumbnailUri: async () => null }),
  captureController: (take: () => Promise<string>) =>
    new (jest.requireActual<typeof import('@/features/capture/capture')>(
      '@/features/capture/capture',
    ).CaptureController)({
      userId: () => 'A',
      makeId: () => 'capture',
      permission: () => mockPermission(),
      exclude: async () => {},
      take,
      persist: () => mockPersist(),
      claimGallery: async () => true,
      saveGallery: async () => {},
      galleryResult: async () => {},
      handoff: async () => {},
      discardTemporary: async () => {},
    }),
}));

let tree: TestTree;
let changeState: (state: AppStateStatus) => void;
let pressBack: () => boolean | null | undefined;
const viewfinder = () => tree.root.findByType('Viewfinder');
const camera = () => tree.root.findByType('Camera');
const problem = () =>
  tree.root.findAll((node) => node.props.accessibilityLiveRegion === 'polite')[0]?.props.children;
async function flush(action: () => void = () => {}) {
  await renderer.act(async () => {
    action();
    await new Promise<void>((resolve) => setImmediate(resolve));
  });
}
async function open() {
  await flush(() => {
    tree = renderer.create(createElement(ViewfinderScreen, { eventId: 'event' }));
  });
  await flush(() => camera().props.onCameraReady!());
  await flush(() => camera().props.onCameraReady!());
  expect(viewfinder().props.ready).toBe(true);
}
beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
  jest.setSystemTime(new Date('2026-10-10T01:00:00Z'));
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Platform.OS = 'android';
  AppState.currentState = 'active';
  mockMounts.count = 0;
  mockTake.mockClear();
  mockDismiss.mockClear();
  mockPersist.mockReset().mockResolvedValue(undefined);
  mockSizes.mockClear();
  jest.mocked(discardCameraPhoto).mockClear();
  mockPermission.mockReset().mockResolvedValue(true);
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
    changeState = listener;
    return { remove: jest.fn() };
  });
  jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_type, listener) => {
    pressBack = listener as typeof pressBack;
    return { remove: jest.fn() };
  });
  jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
});
afterEach(async () => {
  if (tree) await flush(() => tree.unmount());
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('native viewfinder lifecycle', () => {
  it('keeps one native view while choosing the output and switching lenses', async () => {
    await open();
    expect(mockMounts.count).toBe(1);
    mockSizes.mockResolvedValueOnce(['3000x2000']);
    await flush(() => viewfinder().props.onFlip());
    expect(viewfinder().props.ready).toBe(false);
    expect(camera().props.facing).toBe('front');
    await flush(() => camera().props.onCameraReady!());
    await flush(() => camera().props.onCameraReady!());
    expect(mockMounts.count).toBe(1);
    expect(camera().props.pictureSize).toBe('3000x2000');
    expect(mockSizes).toHaveBeenCalledTimes(2);
    expect(viewfinder().props.ready).toBe(true);
  });

  it('shoots the front camera at the 4:3 size CameraX binds and refuses another shape', async () => {
    await open();
    mockSizes.mockResolvedValueOnce(['1920x1080', '3440x2448', '3264x2448']);
    await flush(() => viewfinder().props.onFlip());
    await flush(() => camera().props.onCameraReady!());
    await flush(() => camera().props.onCameraReady!());
    expect(camera().props.pictureSize).toBe('3264x2448');
    expect(camera().props.ratio).toBe('4:3');
    mockTake.mockResolvedValueOnce({ uri: 'file:///selfie.jpg', width: 3264, height: 2448 });
    await flush(() => viewfinder().props.onShutter());
    expect(mockTake).toHaveBeenCalledTimes(1);
    expect(problem()).toBeUndefined();
    mockTake.mockResolvedValueOnce({ uri: 'file:///selfie.jpg', width: 3440, height: 2448 });
    await flush(() => viewfinder().props.onShutter());
    expect(mockTake).toHaveBeenCalledTimes(2);
    expect(problem()).toContain('does not match its preview bounds (3264x2448)');
    // The matching shot keeps its file for a draft. The mismatched one is removed before the error.
    expect(discardCameraPhoto).toHaveBeenCalledTimes(1);
    expect(discardCameraPhoto).toHaveBeenCalledWith('file:///selfie.jpg');
  });

  it('waits for the resumed camera after the gallery permission prompt', async () => {
    await open();
    let grant!: (allowed: boolean) => void;
    mockPermission.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          grant = resolve;
        }),
    );
    await flush(() => viewfinder().props.onShutter());
    await flush(() => changeState('background'));
    await flush(() => changeState('active'));
    await flush(() => grant(true));
    expect(mockTake).not.toHaveBeenCalled();
    expect(viewfinder().props.ready).toBe(false);
    await flush(() => camera().props.onCameraReady!());
    expect(mockTake).toHaveBeenCalledTimes(1);
  });

  it('ignores photo dimensions returned by a camera that has since paused', async () => {
    await open();
    let oldSizes!: (sizes: string[]) => void;
    mockSizes.mockImplementationOnce(
      () =>
        new Promise<string[]>((resolve) => {
          oldSizes = resolve;
        }),
    );
    await flush(() => viewfinder().props.onFlip());
    await flush(() => camera().props.onCameraReady!());
    await flush(() => changeState('background'));
    await flush(() => changeState('active'));
    await flush(() => camera().props.onCameraReady!());
    await flush(() => camera().props.onCameraReady!());
    await flush(() => oldSizes(['1920x1080']));
    expect(camera().props.pictureSize).toBe('4000x3000');
    expect(viewfinder().props.ready).toBe(true);
  });

  it('does not take an admitted shot after the camera screen closes', async () => {
    await open();
    let grant!: (allowed: boolean) => void;
    mockPermission.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          grant = resolve;
        }),
    );
    await flush(() => viewfinder().props.onShutter());
    await flush(() => changeState('background'));
    await flush(() => changeState('active'));
    await flush(() => grant(true));
    await flush(() => tree.unmount());
    expect(mockTake).not.toHaveBeenCalled();
  });

  // A shot the camera hands over when the test says so.
  function slowShot() {
    let hand!: (photo: { uri: string; width: number; height: number }) => void;
    mockTake.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          hand = resolve;
        }),
    );
    return () => hand({ uri: 'file:///photo.jpg', width: 4000, height: 3000 });
  }

  it.each(['Back', 'Close'])('%s right after the shutter waits for the photo', async (way) => {
    await open();
    const hand = slowShot();
    await flush(() => viewfinder().props.onShutter());
    await flush(() => {
      if (way === 'Back') expect(pressBack()).toBe(true);
      else viewfinder().props.onClose();
    });
    expect(mockDismiss).not.toHaveBeenCalled();
    expect(tree.root.findAllByType('Camera')).toHaveLength(1);
    await flush(hand);
    expect(mockPersist).toHaveBeenCalledTimes(1);
    expect(mockDismiss).toHaveBeenCalledTimes(1);
  });

  it('leaves at once when no shot is with the camera', async () => {
    await open();
    expect(pressBack()).toBe(false);
    await flush(() => viewfinder().props.onClose());
    expect(mockDismiss).toHaveBeenCalledTimes(1);
  });

  it('stops waiting after 3 s, and says so if the photo never came', async () => {
    await open();
    let fail!: (error: Error) => void;
    mockTake.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    await flush(() => viewfinder().props.onShutter());
    await flush(() => viewfinder().props.onClose());
    await flush(() => jest.advanceTimersByTime(2_999));
    expect(mockDismiss).not.toHaveBeenCalled();
    await flush(() => jest.advanceTimersByTime(1));
    expect(mockDismiss).toHaveBeenCalledTimes(1);
    await flush(() => tree.unmount());
    await flush(() => fail(new Error('The camera could not take the photo.')));
    expect(Alert.alert).toHaveBeenCalledWith(
      'Photo not saved',
      'The camera could not take the photo.',
    );
  });

  it('frees the shutter while the photo saves, and saves it after the screen closes', async () => {
    await open();
    let save!: () => void;
    mockPersist.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          save = () => resolve(undefined);
        }),
    );
    await flush(() => viewfinder().props.onShutter());
    expect(viewfinder().props.busy).toBe(false);
    await flush(() => viewfinder().props.onShutter());
    expect(mockTake).toHaveBeenCalledTimes(2);
    await flush(() => tree.unmount());
    await flush(save);
    expect(mockPersist).toHaveBeenCalledTimes(2);
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it('says a photo was not saved when the save fails after the screen closed', async () => {
    await open();
    let fail!: () => void;
    mockPersist.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = () => reject(new Error('disk'));
        }),
    );
    await flush(() => viewfinder().props.onShutter());
    await flush(() => tree.unmount());
    await flush(fail);
    expect(Alert.alert).toHaveBeenCalledWith(
      'Photo not saved',
      expect.stringContaining('Check free space'),
    );
  });
});
