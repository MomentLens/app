import { useIsFocused } from 'expo-router';
import { useEffect } from 'react';

import { BENCH_ENABLED, benchMark, type BenchScreen } from '@/lib/bench-marks';

// Its own file so that bench-marks.ts, which the photo tile and the camera import, never loads
// expo-router.
// The end of touch to destination (D-196): the first frame after a destination screen takes focus,
// whether it shows its content or its placeholder. The harness pairs it with the tap it found in the
// trace. Focus, not mount, because Home and My Media are tabs that stay mounted after their first
// visit, and a screen returned to with Back takes focus again too; the harness reads only the mark
// that follows a timed tap.
export function useBenchScreen(screen: BenchScreen): void {
  const focused = useIsFocused();
  useEffect(() => {
    if (!BENCH_ENABLED || !focused) return;
    const frame = requestAnimationFrame(() => benchMark(`screen-${screen}`));
    return () => cancelAnimationFrame(frame);
  }, [screen, focused]);
}

// Rendered only under `BENCH_ENABLED &&`, so other builds never call useIsFocused for it and the
// minifier drops the element.
export function BenchScreenMark({ screen }: { screen: BenchScreen }): null {
  useBenchScreen(screen);
  return null;
}
