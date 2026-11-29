import { useLocalSearchParams } from 'expo-router';

import { EventPreferencesScreen } from '@/features/settings/event-preferences-screen';

export default function EventPreferencesRoute() {
  const { eventId } = useLocalSearchParams<{ eventId: string }>();
  return <EventPreferencesScreen eventId={eventId} />;
}
