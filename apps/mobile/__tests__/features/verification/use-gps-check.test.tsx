import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { GetEventResponse, GpsReading, SubEvent } from '@momentlens/shared-types';
import { createElement, useEffect } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import type { LocationObject } from 'expo-location';

import { useGpsCheck, useLocating, useLocationCheck } from '@/features/verification/use-gps-check';
import { renderer, type TestTree } from '../../../test-support/renderer';

const EVENT = '00000000-0000-4000-8000-000000000001';
const SUB = '00000000-0000-4000-8000-000000000003';
const AT = Date.parse('2026-10-11T12:30:00.000Z');
const mockSchedule: { subEvents: SubEvent[] } = {
  subEvents: [
    {
      id: SUB,
      name: 'Mehndi',
      description: null,
      startsAt: '2026-10-11T12:00:00.000Z',
      endsAt: '2026-10-11T13:00:00.000Z',
      verificationRadiusM: 200,
      venue: { id: EVENT, name: 'Hall', lat: 31, lng: 74 },
    },
  ],
};
let mockEvent: Pick<GetEventResponse, 'verification'>;
let mockHeld: GpsReading[];
let mockAsked: boolean;
let mockChanged: (() => void) | undefined;
const mockPermission = jest.fn(async () => ({ granted: true, canAskAgain: true }));
const mockRequest = jest.fn(async () => ({ granted: false, canAskAgain: false }));
const mockPosition = jest.fn<() => Promise<LocationObject>>();
const mockServices = jest.fn(async () => true);
const mockRelease = jest.fn<(...args: unknown[]) => Promise<number>>().mockResolvedValue(1);
const mockSave = jest.fn(async (_owner: string, _eventId: string, fixes: readonly GpsReading[]) => {
  mockHeld = [...fixes];
  mockChanged?.();
});

jest.mock('expo-location', () => ({
  Accuracy: { High: 4 },
  getForegroundPermissionsAsync: () => mockPermission(),
  requestForegroundPermissionsAsync: () => mockRequest(),
  getCurrentPositionAsync: () => mockPosition(),
  hasServicesEnabledAsync: () => mockServices(),
}));
jest.mock('react-native-mmkv', () => ({
  createMMKV: () => ({
    getBoolean: () => mockAsked,
    set: (_key: string, value: boolean) => {
      mockAsked = value;
    },
  }),
}));
jest.mock('@/features/event-shell/use-event', () => ({ useEvent: () => ({ data: mockEvent }) }));
jest.mock('@/features/schedule/use-sub-events', () => ({
  useSubEvents: () => ({ data: mockSchedule }),
}));
jest.mock('@/hooks/use-now', () => ({ useNow: () => new Date('2026-10-11T12:30:00.000Z') }));
jest.mock('@/stores/auth', () => ({
  useAuthStore: Object.assign(
    (select: (state: { userId: string }) => unknown) => select({ userId: 'A' }),
    { getState: () => ({ userId: 'A' }) },
  ),
}));
jest.mock('@/features/upload-queue/queue', () => ({
  getGpsReadings: async () => ({ list: async () => mockHeld, save: mockSave }),
  getQrScans: async () => ({ list: async () => [] }),
  getQueue: async () => ({
    subscribe: (listener: () => void) => {
      mockChanged = listener;
      return () => {
        mockChanged = undefined;
      };
    },
  }),
  release: (...args: unknown[]) => mockRelease(...args),
}));

let tree: TestTree | undefined;
let changeState: (state: AppStateStatus) => void;
const fix = (lat = 32): LocationObject => ({
  coords: {
    latitude: lat,
    longitude: 74,
    accuracy: 10,
    altitude: null,
    altitudeAccuracy: null,
    heading: null,
    speed: null,
  },
  timestamp: Date.now(),
});
function Probe() {
  useGpsCheck(EVENT);
  return null;
}
async function flush(action: () => void = () => {}) {
  await renderer.act(async () => {
    action();
    await new Promise<void>((resolve) => setImmediate(resolve));
  });
}
async function open() {
  await flush(() => {
    tree = renderer.create(createElement(Probe));
  });
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
  jest.setSystemTime(AT);
  AppState.currentState = 'active';
  mockEvent = { verification: { everySubEvent: false, subEventIds: [] } };
  mockHeld = [];
  mockAsked = false;
  mockChanged = undefined;
  mockPermission.mockReset().mockResolvedValue({ granted: true, canAskAgain: true });
  mockRequest.mockClear();
  mockRelease.mockClear();
  mockSave.mockClear();
  mockPosition.mockReset().mockImplementation(async () => fix());
  mockServices.mockReset().mockResolvedValue(true);
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
    changeState = listener;
    return { remove: jest.fn() };
  });
});
afterEach(async () => {
  await flush(() => tree?.unmount());
  tree = undefined;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('GPS lifecycle and cadence', () => {
  it('shows location off after a refused permission without requesting it again', async () => {
    let location!: ReturnType<typeof useLocationCheck>;
    function PermissionProbe() {
      const state = useLocationCheck(true);
      useEffect(() => {
        location = state;
      }, [state]);
      return null;
    }
    mockPermission.mockResolvedValue({ granted: false, canAskAgain: false });
    await flush(() => {
      tree = renderer.create(createElement(PermissionProbe));
    });
    expect(location.off).toBe(true);
    expect(mockRequest).not.toHaveBeenCalled();
  });
  it('the location action prompts only after an explicit tap and wakes a new check', async () => {
    let location!: ReturnType<typeof useLocationCheck>;
    function PermissionProbe() {
      const state = useLocationCheck(true);
      useEffect(() => {
        location = state;
      }, [state]);
      return null;
    }
    mockPermission.mockResolvedValue({ granted: false, canAskAgain: true });
    await flush(() => {
      tree = renderer.create(createElement(PermissionProbe));
    });
    expect(mockRequest).not.toHaveBeenCalled();
    await renderer.act(async () => {
      await location.enable();
    });
    expect(mockRequest).toHaveBeenCalledTimes(1);
    expect(mockAsked).toBe(true);
  });
  describe('finding the location', () => {
    let finding: boolean[];
    function LocatingProbe() {
      useGpsCheck(EVENT);
      const now = useLocating(EVENT);
      useEffect(() => {
        finding.push(now);
      }, [now]);
      return null;
    }
    const openProbe = () =>
      flush(() => {
        finding = [];
        tree = renderer.create(createElement(LocatingProbe));
      });

    it('lasts from the first check to its end, and later checks say nothing', async () => {
      let found!: (value: LocationObject) => void;
      mockPosition.mockImplementationOnce(() => new Promise((resolve) => (found = resolve)));
      await openProbe();
      expect(finding).toEqual([false, true]);
      await flush(() => found(fix()));
      expect(finding).toEqual([false, true, false]);
      await flush(() => jest.advanceTimersByTime(60_000));
      expect(mockPosition).toHaveBeenCalledTimes(2);
      expect(finding).toEqual([false, true, false]);
    });

    it('gives up after 20 seconds, and when the location cannot be read', async () => {
      mockPosition.mockImplementationOnce(() => new Promise(() => undefined));
      await openProbe();
      await flush(() => jest.advanceTimersByTime(19_999));
      expect(finding.at(-1)).toBe(true);
      await flush(() => jest.advanceTimersByTime(1));
      expect(finding.at(-1)).toBe(false);
      await flush(() => tree!.unmount());
      mockPosition.mockRejectedValueOnce(new Error('no provider'));
      await openProbe();
      expect(finding.at(-1)).toBe(false);
    });
  });
  it('reads once on open and every 60 seconds despite cache and queue updates', async () => {
    await open();
    expect(mockPosition).toHaveBeenCalledTimes(1);
    await flush(() => {
      jest.advanceTimersByTime(30_000);
      mockEvent = { verification: { everySubEvent: false, subEventIds: [] } };
      tree!.update(createElement(Probe));
      mockChanged?.();
    });
    expect(mockPosition).toHaveBeenCalledTimes(1);
    await flush(() => jest.advanceTimersByTime(29_999));
    expect(mockPosition).toHaveBeenCalledTimes(1);
    await flush(() => jest.advanceTimersByTime(1));
    expect(mockPosition).toHaveBeenCalledTimes(2);
  });

  it('stops in the background and reads once on foreground', async () => {
    await open();
    await flush(() => {
      AppState.currentState = 'background';
      changeState('background');
    });
    await flush(() => jest.advanceTimersByTime(120_000));
    expect(mockPosition).toHaveBeenCalledTimes(1);
    await flush(() => {
      AppState.currentState = 'active';
      changeState('active');
    });
    expect(mockPosition).toHaveBeenCalledTimes(2);
  });

  it('stops after a local fix, resumes at the next minute when it is consumed, and stops on server coverage', async () => {
    mockPosition.mockImplementation(async () => fix(31));
    await open();
    expect(mockSave).toHaveBeenCalledTimes(1);
    await flush(() => jest.advanceTimersByTime(10_000));
    await flush(() => {
      mockHeld = [];
      mockChanged?.();
    });
    await flush(() => jest.advanceTimersByTime(49_999));
    expect(mockPosition).toHaveBeenCalledTimes(1);
    await flush(() => jest.advanceTimersByTime(1));
    expect(mockPosition).toHaveBeenCalledTimes(2);
    await flush(() => {
      mockHeld = [];
      mockEvent = { verification: { everySubEvent: true, subEventIds: [] } };
      tree!.update(createElement(Probe));
    });
    await flush(() => jest.advanceTimersByTime(120_000));
    expect(mockPosition).toHaveBeenCalledTimes(2);
  });

  it('never repeats the system permission prompt after denial or a hook remount', async () => {
    mockPermission.mockResolvedValue({ granted: false, canAskAgain: true });
    await open();
    expect(mockRequest).toHaveBeenCalledTimes(1);
    await flush(() => jest.advanceTimersByTime(60_000));
    await flush(() => tree!.unmount());
    await open();
    expect(mockRequest).toHaveBeenCalledTimes(1);
    expect(mockPosition).not.toHaveBeenCalled();
  });
});
