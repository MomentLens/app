import { useLocalSearchParams } from 'expo-router';
import { ViewfinderScreen } from '@/features/capture/viewfinder-screen';
import { BENCH_ENABLED } from '@/lib/bench-marks';
import { BenchScreenMark } from '@/lib/bench-screen-mark';

export default function CaptureRoute() {
  const { eventId } = useLocalSearchParams<{ eventId: string }>();
  return (
    <>
      {BENCH_ENABLED && <BenchScreenMark screen="capture" />}
      <ViewfinderScreen eventId={eventId} />
    </>
  );
}
