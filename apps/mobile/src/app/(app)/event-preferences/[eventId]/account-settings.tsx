import { useLocalSearchParams } from 'expo-router';

import { AccountSettingsScreen } from '@/features/settings/account-settings-screen';

export default function EventPreferencesAccountSettingsRoute() {
  const { eventId } = useLocalSearchParams<{ eventId: string }>();
  return <AccountSettingsScreen mode="sheet" basePath={`/event-preferences/${eventId}`} />;
}
