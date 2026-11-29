import type { MembershipRole } from '@momentlens/shared-types';
import { useRouter } from 'expo-router';
import type { ReactElement, ReactNode } from 'react';
import { Pressable, type RefreshControlProps } from 'react-native';

import { Avatar } from '@/components/ui/avatar';
import { LargeTitleScreen } from '@/components/ui/large-title-screen';
import type { BarAction, LargeTitleList } from '@/components/ui/large-title-screen.types';
import { useEventId } from '@/features/event-shell/event-id';
import { useEvent } from '@/features/event-shell/use-event';
import { formatEventDates } from '@/features/events/format';
import { byPlatform } from '@/lib/copy';

const ROLE_LINE: Record<MembershipRole, string> = {
  admin: "You're the Admin",
  guest: "You're a Guest",
  photographer: "You're a Photographer",
};

interface EventTabScreenProps {
  actions?: BarAction[];
  // The bar's title while the screen replaces the event's own, such as Home's selection count
  // (S-28). Left out, it is the event's name.
  title?: string;
  // The line under the large title. `null` hides it, which selection does.
  subtitle?: string | null;
  leading?: BarAction;
  compact?: boolean;
  hideAvatar?: boolean;
  refreshControl?: ReactElement<RefreshControlProps>;
  bottomInset?: number;
  overlay?: ReactNode;
  contentClassName?: string;
  renderList?: (list: LargeTitleList) => ReactNode;
  children?: ReactNode;
}

// The first screen of every Event shell tab, under the Event header (spec §2.5.1, D-119, D-125):
// the platform's back button to Events, the event's name as the large title, which stays in the
// bar once it collapses, its dates and the caller's role under it, and the avatar at the bar's
// trailing end opening Event Preferences (spec §2.5.11, D-132). No cover (D-119).
export function EventTabScreen({
  children,
  actions,
  title,
  subtitle,
  leading,
  compact,
  hideAvatar,
  ...screen
}: EventTabScreenProps) {
  const router = useRouter();
  const eventId = useEventId();
  const event = useEvent(eventId).data?.event;
  const line =
    subtitle === undefined
      ? event
        ? `${formatEventDates(new Date(event.startsAt), new Date(event.endsAt))} · ${ROLE_LINE[event.role]}`
        : undefined
      : (subtitle ?? undefined);

  return (
    <LargeTitleScreen
      title={title ?? event?.name ?? ''}
      subtitle={line}
      // router.back() inside the tabs would step back through them first on Android.
      back={leading ? undefined : { label: 'Back to Events', onPress: () => router.dismissTo('/') }}
      leading={leading}
      compact={compact}
      actions={actions}
      trailing={
        hideAvatar ? undefined : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={byPlatform('Event Preferences', 'Event preferences')}
            hitSlop={8}
            onPress={() =>
              router.push({ pathname: '/event-preferences/[eventId]', params: { eventId } })
            }
            className="active:opacity-80">
            <Avatar size={32} />
          </Pressable>
        )
      }
      {...screen}>
      {children}
    </LargeTitleScreen>
  );
}
