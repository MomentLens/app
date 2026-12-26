import type { MediaImage } from '@momentlens/shared-types';

import { recheckEvent, retryUnlessRefused } from '@/features/event-shell/use-event';
import { ApiError, getMediaImages } from '@/lib/api';

const FULL_RENEW_AFTER = 45 * 60 * 1000;

// What every version of that photo's key starts with, for a Retry to invalidate.
export function fullImageQueryKey(eventId: string, mediaId: string) {
  return ['media-images', eventId, 'display', mediaId] as const;
}

// One photo's 2048 px display image for this viewer, signed by the serving endpoint (root
// invariant 3, D-213). The single photo view and Blur an Area share this key, so opening Blur from
// the viewer reuses the file it already signed. Downloads, shares and moves request `size: 'full'`
// separately. The key carries `variant_version`, so a regeneration while either screen is open
// signs the new file and never shows the old one (root invariant 2). A null image means the
// endpoint left the photo out: this viewer may no longer see it (D-148).
export function fullImageQuery(
  eventId: string,
  mediaId: string,
  variantVersion: number | undefined,
) {
  return {
    queryKey: [...fullImageQueryKey(eventId, mediaId), variantVersion ?? 'unknown'] as const,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<MediaImage | null> => {
      try {
        const response = await getMediaImages(
          eventId,
          { mediaIds: [mediaId], size: 'display' },
          signal,
        );
        return response.images[mediaId] ?? null;
      } catch (error) {
        if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
          recheckEvent(eventId);
        }
        throw error;
      }
    },
    staleTime: FULL_RENEW_AFTER,
    refetchInterval: FULL_RENEW_AFTER,
    retry: retryUnlessRefused,
  };
}
