import { getPermissionsAsync, requestPermissionsAsync } from 'expo-notifications';
import { Platform } from 'react-native';
import { createMMKV } from 'react-native-mmkv';

import { askNotificationsOnce } from '@/features/upload-queue/background';

import { ensureChannels } from './channels';

const preferences = createMMKV({ id: 'device-preferences' });

// One flag for the whole device, set by whichever asks first: the upload service (D-158), Pending
// Approval or the first event opened (D-186). After a denial nothing asks again.
const NOTIFICATIONS_ASKED_KEY = 'uploadNotificationsAsked';

// Android's notification prompt, at most once on this device. iOS registers no push token in the
// demo (D-186), so it is never asked. The channels come first, because Android 13 shows no prompt
// until one exists.
export async function askNotificationsOnceOnDevice(): Promise<void> {
  if (Platform.OS === 'android') {
    await ensureChannels();
  }
  await askNotificationsOnce({
    android: Platform.OS === 'android',
    asked: () => preferences.getBoolean(NOTIFICATIONS_ASKED_KEY) === true,
    markAsked: () => preferences.set(NOTIFICATIONS_ASKED_KEY, true),
    current: getPermissionsAsync,
    request: requestPermissionsAsync,
  });
}
