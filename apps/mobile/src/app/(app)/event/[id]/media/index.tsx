import { BENCH_ENABLED } from '@/lib/bench-marks';
import { BenchScreenMark } from '@/lib/bench-screen-mark';
import { MyMediaScreen } from '@/features/my-media/my-media-screen';

// The bench build marks the tab's first frame on each focus, for touch to destination (D-196).
export default function MyMediaTab() {
  return (
    <>
      {BENCH_ENABLED && <BenchScreenMark screen="my-media" />}
      <MyMediaScreen />
    </>
  );
}
