import { requireOptionalNativeModule } from 'expo';

// The app people use day to day, on the Pixel too. Its development build carries the catalog's code
// because Metro serves the same bundle to it and to the test app, but opening the catalog there
// freezes its clock and replaces an invite waiting to be joined (D-198).
const REAL_ID = 'me.momentlens.app';

// The id of the app that is installed. Expo's config cannot say, since Metro sends the same config
// to every build. expo-notifications brings this module in, so it is in every build of the app.
function installedId(): string | null {
  return (
    requireOptionalNativeModule<{ applicationId: string | null }>('ExpoApplication')
      ?.applicationId ?? null
  );
}

export function catalogAllowed(id: string | null = installedId()): boolean {
  return id !== REAL_ID;
}
