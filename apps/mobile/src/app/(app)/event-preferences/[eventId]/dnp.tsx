import { useLocalSearchParams } from 'expo-router';

import { DnpScreen } from '@/features/settings/dnp-screen';

export default function EventPreferencesDnpRoute() {
  const { eventId } = useLocalSearchParams<{ eventId: string }>();
  return <DnpScreen eventId={eventId} />;
}
