import Constants from 'expo-constants';
import {
  addPushTokenListener,
  getExpoPushTokenAsync,
  getPermissionsAsync,
  type DevicePushToken,
} from 'expo-notifications';
import { Platform } from 'react-native';
import { createMMKV } from 'react-native-mmkv';

import { deletePushToken, registerPushToken } from '@/lib/api';
import { useAuthStore } from '@/stores/auth';

import { ensureChannels } from './channels';
import { askNotificationsOnceOnDevice } from './permission';

// This phone's push token on the API (arch:push_token, D-186). Android only: the demo has no APNs
// key, so iOS registers nothing.
//
// The token registered last is kept with its account, so a sign-out can delete it without asking
// Expo again, and offline. It names no event and no photo.
const storage = createMMKV({ id: 'push' });
const REGISTERED_KEY = 'registered';
// A sign-out waits at most this long for the delete. Offline it gives up, and the token stays on
// the old account until the next sign-in on this phone moves it (D-186).
const UNREGISTER_TIMEOUT_MS = 5_000;

interface Registered {
  userId: string;
  token: string;
}

function readRegistered(): Registered | null {
  const raw = storage.getString(REGISTERED_KEY);
  if (raw === undefined) return null;
  try {
    const value = JSON.parse(raw) as Partial<Registered>;
    return typeof value.userId === 'string' && typeof value.token === 'string'
      ? { userId: value.userId, token: value.token }
      : null;
  } catch {
    return null;
  }
}

function projectId(): string | undefined {
  const extra = Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined;
  return extra?.eas?.projectId ?? Constants.easConfig?.projectId;
}

// Registrations run one after another, so a launch's and a permission grant's cannot land out of
// order.
let queue: Promise<void> = Promise.resolve();

function enqueue(work: () => Promise<void>): Promise<void> {
  queue = queue.then(work).catch((error: unknown) => {
    console.warn('Registering the push token failed', error);
  });
  return queue;
}

// Registers this phone for `userId` when notifications are allowed: on every launch, after a
// sign-in, after the prompt is answered, and when the push service rolls the token. The API moves
// a token another account held to this one. Best effort: a failure is logged, and the next launch
// tries again.
export function registerForPush(userId: string, devicePushToken?: DevicePushToken): Promise<void> {
  if (Platform.OS !== 'android') {
    return Promise.resolve();
  }
  return enqueue(async () => {
    await ensureChannels();
    const { granted } = await getPermissionsAsync();
    if (!granted || useAuthStore.getState().userId !== userId) {
      return;
    }
    // Passing the token the listener was given keeps this from asking for a device token again,
    // which inside that listener can loop.
    const { data: token } = await getExpoPushTokenAsync({
      projectId: projectId(),
      devicePushToken,
    });
    await registerPushToken(userId, token);
    storage.set(REGISTERED_KEY, JSON.stringify({ userId, token } satisfies Registered));
  });
}

// The prompt at Pending Approval and on the first event opened (D-186), then a registration if
// the person allowed it.
export async function askAndRegisterForPush(userId: string): Promise<void> {
  try {
    await askNotificationsOnceOnDevice();
  } catch (error) {
    console.warn('Asking for notifications failed', error);
  }
  await registerForPush(userId);
}

// Re-registers when the push service replaces this phone's token. Returns the unsubscribe.
export function watchPushToken(userId: string): () => void {
  if (Platform.OS !== 'android') {
    return () => {};
  }
  const subscription = addPushTokenListener((token) => {
    void registerForPush(userId, token);
  });
  return () => subscription.remove();
}

// Deletes this phone's token from the signed-in account before a sign-out (D-186). It never
// throws and never waits longer than UNREGISTER_TIMEOUT_MS. The kept token goes either way, so the
// next account on this phone registers fresh.
export async function unregisterForPush(): Promise<void> {
  const registered = readRegistered();
  storage.remove(REGISTERED_KEY);
  if (registered === null || registered.userId !== useAuthStore.getState().userId) {
    return;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UNREGISTER_TIMEOUT_MS);
  try {
    await deletePushToken(registered.userId, registered.token, controller.signal);
  } catch (error) {
    console.warn('Deleting the push token failed; the next sign-in on this phone moves it', error);
  } finally {
    clearTimeout(timer);
  }
}
