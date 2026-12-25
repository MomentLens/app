import '../../global.css';

import { Fraunces_600SemiBold } from '@expo-google-fonts/fraunces/600SemiBold';
import * as Sentry from '@sentry/react-native';
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client';
import { useFonts } from 'expo-font';
import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useColorScheme } from 'nativewind';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';

import { startSessionSync } from '@/features/auth/session';
import { rootRoute } from '@/features/auth/root-route';
import { useConsentGate } from '@/features/consent/use-consent-gate';
import { LaunchIris } from '@/features/launch/launch-iris';
import { initializeQueue, startUploads } from '@/features/upload-queue/queue';
import { startMoveResume } from '@/features/my-media/move-runtime';
import { useBenchReady } from '@/lib/bench-marks';
import { catalogFlag } from '@/lib/catalog-flag';
import { persistOptions, queryClient } from '@/lib/query-client';
import { SYMBOL_FONT } from '@/lib/symbol-font';
import { useAuthStore } from '@/stores/auth';
import { useServiceStore } from '@/stores/service';
import { initializeTheme } from '@/stores/theme';

// Uncaught errors and native crashes only: no tracing, no session replay. Screenshots, the view
// hierarchy and replay would all send what is on screen to Sentry, and on this app that is photos of
// faces, including people who turned on Do Not Publish. They stay off (apps/mobile/AGENTS.md).
// With EXPO_PUBLIC_SENTRY_DSN unset the SDK reports nothing. Both variables are read with dot
// notation, the only form Expo inlines at build time.
Sentry.init({
  dsn: process.env.EXPO_PUBLIC_SENTRY_DSN,
  environment: process.env.EXPO_PUBLIC_SENTRY_ENVIRONMENT,
  sendDefaultPii: false,
  attachScreenshot: false,
  attachViewHierarchy: false,
});

SplashScreen.preventAutoHideAsync();

// Apply the saved Appearance preference before the first frame paints so the theme does not flash.
initializeTheme();
// Here rather than in an effect, so the store already knows who is signed in when the first frame
// renders, and so the Auth subscription exists before anything auth-js does at startup is announced.
startSessionSync();
// Sweep copies left by a kill before the queue INSERT, whichever tab opens first (D-145).
void initializeQueue().catch(() => {
  // My Media retries initialization and shows a local-storage error.
  console.warn('The upload queue could not be opened. My Media will retry.');
});
// Uploads the signed-in account's queued photos, and moves to the next account's on every switch
// (D-146).
startUploads();
// Finishes a move to Local Only that a kill or a lost answer left before its DELETE (D-160).
startMoveResume();

// The keys are the family names tailwind.config.js uses, so `font-h1` resolves to Fraunces_600SemiBold.
// Each weight is imported from its own path, which keeps the package's other font files out of the
// bundle. Everything else uses the system font (D-124), which needs no loading. Android's icons are
// a font too.
const FONTS = {
  Fraunces_600SemiBold,
  ...SYMBOL_FONT,
};

function RootLayout() {
  const { colorScheme } = useColorScheme();
  const [fontsLoaded, fontError] = useFonts(FONTS);

  useEffect(() => {
    if (fontError) {
      console.warn('Fonts failed to load, so text falls back to the system font.', fontError);
    }
  }, [fontError]);

  // The native splash, the aperture on cream (D-124), hands over to the launch animation on the
  // first frame JavaScript draws (D-168). The fonts load while it plays, and the app renders under
  // it once they settle, so the first frame anyone sees already has its titles in Fraunces. A
  // failed load still renders the app, with system fonts, rather than holding the launch forever.
  const fontsSettled = fontsLoaded || fontError !== null;
  // The animation opens onto the app a frame after the app first renders, so the first screen has
  // been drawn before it shows through.
  const [appDrawn, setAppDrawn] = useState(false);
  const [launchDone, setLaunchDone] = useState(false);
  useEffect(() => {
    if (!fontsSettled) return;
    const frame = requestAnimationFrame(() => setAppDrawn(true));
    return () => cancelAnimationFrame(frame);
  }, [fontsSettled]);
  // The animation unmounts itself when it ends. This is a backstop, so that an animation that
  // never reports its end cannot keep blocking touches.
  useEffect(() => {
    if (!appDrawn || launchDone) return;
    const timer = setTimeout(() => setLaunchDone(true), 4000);
    return () => clearTimeout(timer);
  }, [appDrawn, launchDone]);
  // Half of the bench build's first-usable mark: touches reach the app from this frame on (D-196).
  useBenchReady('launch', launchDone);

  // The provider restores the queries saved for an offline start before any query fetches (D-118).
  return (
    // Gesture Handler's root, which the Schedule's swipe action needs (D-127).
    <GestureHandlerRootView style={{ flex: 1 }}>
      {/* Dark icons on the light palette and light on the dark one, from the launch on. Without it
        Android kept the template theme's white icons, which vanished on the cream background. */}
      <StatusBar style={colorScheme === 'dark' ? 'light' : 'dark'} />
      {fontsSettled ? (
        <PersistQueryClientProvider client={queryClient} persistOptions={persistOptions}>
          <ThemeProvider value={colorScheme === 'dark' ? DarkTheme : DefaultTheme}>
            <RootStack />
          </ThemeProvider>
        </PersistQueryClientProvider>
      ) : (
        <View style={{ flex: 1 }} />
      )}
      {launchDone ? null : <LaunchIris ready={appDrawn} onDone={() => setLaunchDone(true)} />}
    </GestureHandlerRootView>
  );
}

// Exactly one of the first five is open at a time, and a guard that closes on the screen in view
// sends the user to the first one open (Expo Router's protected routes). The rest are always open:
// the recovery link and an invite link have to work in every state, and Manual Join Entry, Join
// Error and Join Blocked are reached signed in and signed out alike (spec §2.4).
//
// Signed in, the app itself opens only once the consent gate says accepted, so the consent screen
// comes before anything else renders, Join Confirmation included (spec §4.18, D-161). Supabase
// Unavailable takes the place of both while it shows (spec §2.5.8). Either one unmounts the app,
// the camera included, because a view drawn on top would sit under the camera and the native
// sheets on iOS. The upload queue lives outside React and keeps running underneath. Inside the
// query provider, which the consent gate's profile query needs.
function RootStack() {
  const status = useAuthStore((state) => state.status);
  const userId = useAuthStore((state) => state.userId);
  const signedIn = status === 'signedIn';
  const unavailable = useServiceStore((state) => state.unavailable);
  const consent = useConsentGate(signedIn ? userId : null);
  const reachable = signedIn && !unavailable;
  // Where a failing guard goes: the screen open in this state (features/auth/root-route.ts).
  const open = rootRoute({ status, unavailable, consent });

  return (
    // The screen catalog opens hundreds of screens in a row, and a picture of one waits until it has
    // stopped sliding in.
    <Stack
      screenOptions={{
        headerShown: false,
        ...(catalogFlag.active ? { animation: 'none' as const } : null),
      }}>
      <Stack.Protected guard={reachable && consent === 'accepted'} redirectTo={open}>
        <Stack.Screen name="(app)" />
      </Stack.Protected>
      <Stack.Protected guard={reachable && consent !== 'accepted'} redirectTo={open}>
        <Stack.Screen name="consent" />
      </Stack.Protected>
      <Stack.Protected guard={signedIn && unavailable} redirectTo={open}>
        <Stack.Screen name="unavailable" />
      </Stack.Protected>
      <Stack.Protected guard={status === 'sessionEnded'} redirectTo={open}>
        <Stack.Screen name="session-ended" />
      </Stack.Protected>
      <Stack.Protected guard={status === 'signedOut'} redirectTo={open}>
        <Stack.Screen name="(auth)" />
      </Stack.Protected>
      <Stack.Screen name="reset-password" />
      <Stack.Screen name="invite/[token]" />
      <Stack.Screen name="join-code" />
      <Stack.Screen name="join-error" />
      <Stack.Screen name="join-blocked" />
    </Stack>
  );
}

// Sentry.wrap adds a breadcrumb for each touch, recorded by component name, not on-screen text.
export default Sentry.wrap(RootLayout);
