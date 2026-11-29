import { Stack } from 'expo-router';

import { useTokenColor } from '@/hooks/use-token-color';

// Event Preferences' own Stack inside the modal sheet (spec §2.5.11, D-132).
export default function EventPreferencesLayout() {
  const background = useTokenColor('background');
  return (
    <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: background } }} />
  );
}
