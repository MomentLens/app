import { useCallback, useRef, useState } from 'react';
import { Alert, Linking } from 'react-native';

import { byPlatform } from '@/lib/copy';

import { SAVE_LIMIT, saveSummary } from './model';
import { downloadDeps } from './runtime';
import { savePhotos, type SaveResult } from './save';
import { sharePhoto, type ShareResult } from './share';

// What the screens say about a save or a share (spec §4.15, D-184). `lost` says nothing here: the
// event shell under the screen shows Access Removed once recheckEvent answers (D-118).

const OFFLINE_TITLE = byPlatform('No Connection', 'No connection');
const OFFLINE_DETAIL = 'Connect to the internet and try again.';
const SAVE_FAILED_TITLE = byPlatform('Could Not Save', 'Could not save');
const SAVE_FAILED_DETAIL = 'Something went wrong on this phone. Try again.';
const SHARE_FAILED_TITLE = 'Could not share the photo';
const SHARE_FAILED_DETAIL = 'Check your connection and try again.';

function permissionAlert(): void {
  Alert.alert(
    byPlatform('Allow Access to Photos', 'Allow access to photos'),
    'MomentLens needs permission to add photos to your gallery. Nothing was saved.',
    [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Open Settings', onPress: () => void Linking.openSettings() },
    ],
  );
}

export function useSavePhotos(eventId: string) {
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const running = useRef(false);

  const save = useCallback(
    (mediaIds: readonly string[]): Promise<SaveResult | null> => {
      // Try Again runs the same save on the photos that failed, so the alert calls back in here.
      const run = async (ids: readonly string[]): Promise<SaveResult | null> => {
        if (running.current) return null;
        running.current = true;
        setProgress({ done: 0, total: Math.min(new Set(ids).size, SAVE_LIMIT) });
        let result: SaveResult;
        try {
          result = await savePhotos(downloadDeps, eventId, ids, (done, total) =>
            setProgress({ done, total }),
          );
        } catch {
          // A network check or permission request that threw: the photos saved so far stay.
          Alert.alert(SAVE_FAILED_TITLE, SAVE_FAILED_DETAIL);
          return null;
        } finally {
          running.current = false;
          setProgress(null);
        }

        if (result.status === 'offline') Alert.alert(OFFLINE_TITLE, OFFLINE_DETAIL);
        else if (result.status === 'permission') permissionAlert();
        else if (result.status === 'done') {
          const { title, detail } = saveSummary(result);
          // A partial save offers Try Again for the photos that failed, in this session only;
          // nothing is queued (D-184).
          const retry = result.failed;
          Alert.alert(
            title,
            detail,
            retry.length > 0
              ? [
                  { text: 'Cancel', style: 'cancel' },
                  { text: 'Try Again', onPress: () => void run(retry) },
                ]
              : [{ text: 'OK' }],
          );
        }
        return result;
      };
      return run(mediaIds);
    },
    [eventId],
  );

  return { save, progress };
}

export function useSharePhoto(eventId: string) {
  const [sharing, setSharing] = useState(false);
  const running = useRef(false);

  const share = useCallback(
    async (mediaId: string): Promise<ShareResult | null> => {
      if (running.current) return null;
      running.current = true;
      setSharing(true);
      let result: ShareResult;
      try {
        result = await sharePhoto(downloadDeps, eventId, mediaId);
      } catch {
        Alert.alert(SHARE_FAILED_TITLE, SHARE_FAILED_DETAIL);
        return null;
      } finally {
        running.current = false;
        setSharing(false);
      }
      if (result === 'offline') Alert.alert(OFFLINE_TITLE, OFFLINE_DETAIL);
      else if (result === 'gone') {
        Alert.alert(
          'This photo is no longer in the album',
          'It was deleted, or you can no longer see it.',
        );
      } else if (result === 'failed') {
        Alert.alert(SHARE_FAILED_TITLE, SHARE_FAILED_DETAIL);
      }
      return result;
    },
    [eventId],
  );

  return { share, sharing };
}
