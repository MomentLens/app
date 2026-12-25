import { ActivityIndicator, Text, View } from 'react-native';

import { useReconnecting } from '@/features/event-shell/connection-watch';

// Above the album while its live connection is down and being retried. The album still loads, only
// later than it would.
export function ReconnectingLine({ eventId }: { eventId: string }) {
  if (!useReconnecting(eventId)) return null;
  return (
    <View
      accessibilityLiveRegion="polite"
      className="flex-row items-center gap-2 px-5 py-1 android:px-4">
      <ActivityIndicator size="small" className="text-textSecondary" />
      <Text className="font-bodySecondary text-bodySecondary text-textSecondary">Reconnecting</Text>
    </View>
  );
}
