import { useLocalSearchParams } from 'expo-router';

import { MyMediaViewer } from '@/features/my-media/viewer';

// My Media's viewer for one photo of this account (spec §4.12, D-160). The item id is the queue's
// or the capture journal's own id, never a media id: a photo the queue has not sent has none.
export default function MyMediaViewerRoute() {
  const { eventId, itemId } = useLocalSearchParams<{ eventId: string; itemId: string }>();
  return <MyMediaViewer eventId={eventId} itemId={itemId} />;
}
