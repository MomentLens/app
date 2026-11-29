import { useSyncExternalStore } from 'react';
import { createMMKV } from 'react-native-mmkv';

import type { CaptureMode } from '@/features/capture/context';
import { startingMode } from '@/features/capture/preferences';

// Phone-only settings in MMKV `device-preferences` (D-105, D-140, D-146, D-153). They stay on
// this device and never follow the account.
const preferences = createMMKV({ id: 'device-preferences' });

const MOBILE_DATA_KEY = 'uploadOverMobileData';
const CAMERA_STARTS_IN_KEY = 'cameraStartsIn';

export function getUploadOverMobileData(): boolean {
  return preferences.getBoolean(MOBILE_DATA_KEY) !== false;
}

export function setUploadOverMobileData(enabled: boolean): void {
  preferences.set(MOBILE_DATA_KEY, enabled);
}

export function getCameraStartsIn(): CaptureMode {
  return startingMode(preferences.getString(CAMERA_STARTS_IN_KEY));
}

export function setCameraStartsIn(mode: CaptureMode): void {
  preferences.set(CAMERA_STARTS_IN_KEY, mode);
}

function subscribeToKey(targetKey: string, listener: () => void): () => void {
  const subscription = preferences.addOnValueChangedListener((changedKey) => {
    if (changedKey === targetKey) listener();
  });
  return () => subscription.remove();
}

export function useUploadOverMobileData(): [boolean, (enabled: boolean) => void] {
  const enabled = useSyncExternalStore(
    (listener) => subscribeToKey(MOBILE_DATA_KEY, listener),
    getUploadOverMobileData,
    getUploadOverMobileData,
  );
  return [enabled, setUploadOverMobileData];
}

export function useCameraStartsIn(): [CaptureMode, (mode: CaptureMode) => void] {
  const mode = useSyncExternalStore(
    (listener) => subscribeToKey(CAMERA_STARTS_IN_KEY, listener),
    getCameraStartsIn,
    getCameraStartsIn,
  );
  return [mode, setCameraStartsIn];
}
