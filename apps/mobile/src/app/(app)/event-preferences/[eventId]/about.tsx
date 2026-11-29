import { useLocalSearchParams } from 'expo-router';

import { AboutScreen } from '@/features/settings/about-screen';

export default function EventPreferencesAboutRoute() {
  const { eventId } = useLocalSearchParams<{ eventId: string }>();
  return <AboutScreen licensesHref={`/event-preferences/${eventId}/licenses`} />;
}
