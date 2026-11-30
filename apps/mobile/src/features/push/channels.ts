import type { PushChannel } from '@momentlens/shared-types';
import { AndroidImportance, setNotificationChannelAsync } from 'expo-notifications';
import { Platform } from 'react-native';

// The two Android channels, and the only two (spec §4.16). The API names one as each message's
// channelId, and Android 8 and later drop a message whose channel the phone lacks, so the ids come
// from shared-types and never change. Their names are what Android's settings show per channel.
const CHANNELS: Record<PushChannel, { name: string; description: string }> = {
  approval_alerts: {
    name: 'Approval alerts',
    description: 'Join requests to your events, and answers to your own requests.',
  },
  album_lifecycle: {
    name: 'Album updates',
    description: 'An event album opening or closing.',
  },
};

let created: Promise<void> | null = null;

// Creates both channels once per launch. Android 13 shows no permission prompt and issues no push
// token until a channel exists, so this runs before either. Creating a channel that exists already
// changes nothing but its name and description. A failure is retried on the next call.
export function ensureChannels(): Promise<void> {
  if (Platform.OS !== 'android') {
    return Promise.resolve();
  }
  created ??= Promise.all(
    (Object.keys(CHANNELS) as PushChannel[]).map((id) =>
      setNotificationChannelAsync(id, { ...CHANNELS[id], importance: AndroidImportance.HIGH }),
    ),
  ).then(
    () => undefined,
    (error: unknown) => {
      created = null;
      throw error;
    },
  );
  return created;
}
