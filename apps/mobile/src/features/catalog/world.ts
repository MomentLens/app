// The screen catalog's one fixture world (D-198): a three-day wedding, its three sub-events, three
// people and eight photos. Every route reads from it, so the screens agree with each other. A
// state changes what the world answers, never which world it is.
//
// Every value here goes through the same shared-types schema as a real answer before a screen sees
// it (src/lib/api.ts), and a test parses every fixture on its own (__tests__/features/catalog).
// Timestamps sit around the frozen clock, so the Nikah is live in every screenshot (spec §4.3).
import type {
  AlbumMediaItem,
  EventListItem,
  EventSummary,
  MediaImage,
  MembershipRole,
  PresignedImage,
  SubEvent,
} from '@momentlens/shared-types';

import { pictureUrl, type PictureName } from '@/features/catalog/pictures';

export const CATALOG_STATES = [
  'loading',
  'empty',
  'loaded',
  'error',
  'dnp-subject',
  'dnp-other',
] as const;
export type CatalogState = (typeof CATALOG_STATES)[number];
export const CATALOG_ROLES = ['admin', 'photographer', 'guest'] as const satisfies MembershipRole[];
export type CatalogRole = (typeof CATALOG_ROLES)[number];

// Saturday 12 December 2026, 15:30 in Karachi: the second day, during the Nikah.
export const FROZEN_NOW = Date.parse('2026-12-12T10:30:00.000Z');

const at = (iso: string) => new Date(iso).toISOString();

// Version 4 UUIDs with fixed digits, so a screenshot never changes between runs.
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

export const IDS = {
  event: id(0x100),
  otherEvent: id(0x101),
  pendingEvent: id(0x102),
  mehndi: id(0x200),
  nikah: id(0x201),
  walima: id(0x202),
  venueHall: id(0x300),
  venueLawn: id(0x301),
  me: id(0x400),
  ayesha: id(0x401),
  bilal: id(0x402),
  cluster: id(0x500),
} as const;

export const PEOPLE = {
  [IDS.me]: { fullName: 'Sana Qureshi', avatar: 'avatar-1' },
  [IDS.ayesha]: { fullName: 'Ayesha Khan', avatar: 'avatar-2' },
  [IDS.bilal]: { fullName: 'Bilal Ahmed', avatar: 'avatar-3' },
} as const satisfies Record<string, { fullName: string; avatar: PictureName }>;

// A presigned image whose cache key names the state, so no picture cached in one state can show
// in another (root invariant 2).
export function image(picture: PictureName, key: string, state: CatalogState): PresignedImage {
  const cacheKey = `catalog/${state}/${key}`;
  return { url: pictureUrl(picture, cacheKey), cacheKey };
}

const HALL = { id: IDS.venueHall, name: 'Pearl Continental Hall', lat: 24.8483, lng: 67.0297 };
const LAWN = { id: IDS.venueLawn, name: 'Marina Lawn', lat: 24.8133, lng: 67.0441 };

export const SUB_EVENTS: SubEvent[] = [
  {
    id: IDS.mehndi,
    name: 'Mehndi',
    description: 'Dholki and mehndi on the lawn.',
    startsAt: at('2026-12-11T14:00:00Z'),
    endsAt: at('2026-12-11T18:00:00Z'),
    verificationRadiusM: 150,
    venue: LAWN,
  },
  {
    id: IDS.nikah,
    name: 'Nikah',
    description: null,
    startsAt: at('2026-12-12T09:00:00Z'),
    endsAt: at('2026-12-12T13:00:00Z'),
    verificationRadiusM: 150,
    venue: HALL,
  },
  {
    id: IDS.walima,
    name: 'Walima',
    description: 'Dinner from 8.',
    startsAt: at('2026-12-13T14:00:00Z'),
    endsAt: at('2026-12-13T18:00:00Z'),
    verificationRadiusM: 200,
    venue: HALL,
  },
];

export function event(role: CatalogRole, state: CatalogState): EventSummary {
  return {
    id: IDS.event,
    name: 'Ayesha & Bilal',
    type: 'wedding',
    role,
    cover: image('cover', `events/${IDS.event}/cover`, state),
    startsAt: SUB_EVENTS[0].startsAt,
    endsAt: SUB_EVENTS[2].endsAt,
    archivedAt: null,
    albumOpen: true,
    deletedAt: null,
  };
}

export function eventList(role: CatalogRole, state: CatalogState): EventListItem[] {
  return [
    {
      ...event(role, state),
      lastViewedAt: at('2026-12-12T08:00:00Z'),
      latestActivityAt: at('2026-12-12T10:20:00Z'),
    },
    {
      id: IDS.otherEvent,
      name: 'Hira & Usman',
      type: 'engagement',
      role: 'guest',
      cover: null,
      startsAt: at('2026-10-03T13:00:00Z'),
      endsAt: at('2026-10-03T18:00:00Z'),
      archivedAt: null,
      albumOpen: false,
      deletedAt: null,
      lastViewedAt: at('2026-10-04T09:00:00Z'),
      latestActivityAt: at('2026-10-03T17:40:00Z'),
    },
  ];
}

interface Photo {
  n: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
  subEventId: string;
  uploader: (typeof IDS)['me' | 'ayesha' | 'bilal'];
  role: MembershipRole;
  capturedAt: string;
  width: number;
  height: number;
  // The viewer's own face is in it, for the Do Not Publish states.
  showsMe: boolean;
}

const PHOTOS: Photo[] = [
  {
    n: 1,
    subEventId: IDS.mehndi,
    uploader: IDS.bilal,
    role: 'photographer',
    capturedAt: at('2026-12-11T15:10:00Z'),
    width: 640,
    height: 480,
    showsMe: false,
  },
  {
    n: 2,
    subEventId: IDS.mehndi,
    uploader: IDS.me,
    role: 'guest',
    capturedAt: at('2026-12-11T16:02:00Z'),
    width: 480,
    height: 640,
    showsMe: true,
  },
  {
    n: 3,
    subEventId: IDS.mehndi,
    uploader: IDS.ayesha,
    role: 'admin',
    capturedAt: at('2026-12-11T17:45:00Z'),
    width: 640,
    height: 480,
    showsMe: false,
  },
  {
    n: 4,
    subEventId: IDS.nikah,
    uploader: IDS.bilal,
    role: 'photographer',
    capturedAt: at('2026-12-12T09:20:00Z'),
    width: 480,
    height: 640,
    showsMe: true,
  },
  {
    n: 5,
    subEventId: IDS.nikah,
    uploader: IDS.bilal,
    role: 'photographer',
    capturedAt: at('2026-12-12T09:41:00Z'),
    width: 640,
    height: 640,
    showsMe: false,
  },
  {
    n: 6,
    subEventId: IDS.nikah,
    uploader: IDS.me,
    role: 'guest',
    capturedAt: at('2026-12-12T10:05:00Z'),
    width: 640,
    height: 480,
    showsMe: false,
  },
  {
    n: 7,
    subEventId: IDS.nikah,
    uploader: IDS.ayesha,
    role: 'admin',
    capturedAt: at('2026-12-12T10:12:00Z'),
    width: 480,
    height: 640,
    showsMe: true,
  },
  {
    n: 8,
    subEventId: IDS.nikah,
    uploader: IDS.bilal,
    role: 'photographer',
    capturedAt: at('2026-12-12T10:25:00Z'),
    width: 640,
    height: 480,
    showsMe: false,
  },
];

export const mediaId = (n: number) => id(0x600 + n);

const dnp = (state: CatalogState) => state === 'dnp-subject' || state === 'dnp-other';

// A photo that shows the viewer is regenerated once the blur lands, so its version moves on.
function version(photo: Photo, state: CatalogState): number {
  return dnp(state) && photo.showsMe ? 2 : 1;
}

export function albumMedia(state: CatalogState): AlbumMediaItem[] {
  // Newest first, as the album lists them.
  return [...PHOTOS].reverse().map((photo) => ({
    id: mediaId(photo.n),
    subEventId: photo.subEventId,
    capturedAt: photo.capturedAt,
    uploaderUserId: photo.uploader,
    uploaderName: PEOPLE[photo.uploader].fullName,
    uploaderRole: photo.role,
    width: photo.width,
    height: photo.height,
    variantVersion: version(photo, state),
  }));
}

export function sectionCounts() {
  return SUB_EVENTS.map((subEvent) => ({
    subEventId: subEvent.id,
    count: PHOTOS.filter((photo) => photo.subEventId === subEvent.id).length,
  }));
}

type PhotoName = Extract<PictureName, `photo-${string}`>;

// What the worker's `thumbhash.encode` gives for each bundled photo (S-55). Some pairs are equal,
// because that photo's pixelated patch is too small to change so coarse a code.
const THUMBHASHES: Record<PhotoName, string> = {
  'photo-1': 'sSgKDYRjl4bfaHmFd1l3mTHydAV4',
  'photo-1-blurred': 'sSgKDYRjl4bfaHmFd1l3mTHydAV4',
  'photo-2': 'bOgFDQKofhS/h+CZh8Syt8WgDMy5',
  'photo-2-blurred': 'bOgFDQKofhS/h+CZh8Szt8WgDMy5',
  'photo-3': 'JykOLYSwi4c2l3l5dYiYiLVgegiH',
  'photo-3-blurred': 'JykOLYSwi4g2l3l5dYiIiLVgegiH',
  'photo-4': 'pzkOFQKBmn92OHRYhnh3h6DBYjmP',
  'photo-4-blurred': 'pzkOFQKBmn92OHRYhnh3h6DBYjmP',
  'photo-5': '7jgKDwSbcHdMg2ZNdriXiZmYZwcjY2IA',
  'photo-5-blurred': '7jgKDwSbcHdMg2ZNdriXiZmYZwcjY2IA',
  'photo-6': 'r/gJDYJppoVfd5aHh3iHeQ4xiIC1',
  'photo-6-blurred': 'r/gJDYJppoVfd5aHh3iHeQ4xiIC1',
  'photo-7': 'KzkGLQIQrQWpathZbWa2plMwewjW',
  'photo-7-blurred': 'KzkGLQIQrQWpathZbWa2plMwewnW',
  'photo-8': 'pzkKFYKQeph/ZXedVWeHmLagjQqq',
  'photo-8-blurred': 'pzkKFYKQeph/ZXedVWeHmLagjQq6',
};

// The file each viewer gets (D-57). Under Do Not Publish the subject gets their own variant,
// unblurred, with the own-variant flag that draws the self-visible marker (spec §4.11), and every
// other viewer gets the blurred one. The app never learns who the subject is (D-86).
export function mediaImage(n: number, size: 'thumbnail' | 'full', state: CatalogState): MediaImage {
  const photo = PHOTOS.find((p) => p.n === n);
  if (!photo) throw new Error(`The catalog has no photo ${n}.`);
  const blurred = state === 'dnp-other' && photo.showsMe;
  const picture = `photo-${n}${blurred ? '-blurred' : ''}` as PhotoName;
  const key = `media/${mediaId(n)}/${size}/v${version(photo, state)}${blurred ? '/blurred' : ''}`;
  return {
    ...image(picture, key, state),
    isOwnVariant: state === 'dnp-subject' && photo.showsMe,
    thumbhash: THUMBHASHES[picture],
  };
}

export function photoNumber(mediaIdValue: string): number | null {
  const photo = PHOTOS.find((p) => mediaId(p.n) === mediaIdValue);
  return photo ? photo.n : null;
}

export function mediaDetail(n: number, state: CatalogState) {
  const photo = PHOTOS.find((p) => p.n === n);
  return {
    // As the API answers it: true only when another person's face is blurred in this viewer's file,
    // so never for the subject on their own photo.
    hasPrivacyBlur: state === 'dnp-other' && photo?.showsMe === true,
    hasManualBlur: false,
    flaggedByMe: false,
  };
}

export function uploaders(state: CatalogState) {
  return Object.entries(PEOPLE).map(([userId, person], i) => ({
    userId,
    fullName: person.fullName,
    role: (['guest', 'admin', 'photographer'] as const)[i],
    photoCount: PHOTOS.filter((photo) => photo.uploader === userId).length,
    avatar: image(person.avatar, `avatars/${userId}`, state),
  }));
}

export function people(state: CatalogState) {
  return [IDS.ayesha, IDS.bilal].map((userId) => ({
    userId,
    fullName: PEOPLE[userId].fullName,
    photoCount: 3,
    avatar: image(PEOPLE[userId].avatar, `avatars/${userId}`, state),
  }));
}

export function photoFaces(n: number) {
  const photo = PHOTOS.find((p) => p.n === n);
  return [
    { kind: 'person' as const, userId: IDS.ayesha, fullName: PEOPLE[IDS.ayesha].fullName },
    ...(photo?.showsMe ? [] : [{ kind: 'unknown' as const, clusterId: IDS.cluster }]),
  ];
}

export function profile(state: CatalogState, consentRequired = false) {
  return {
    userId: IDS.me,
    fullName: PEOPLE[IDS.me].fullName,
    avatar: image('avatar-1', `avatars/${IDS.me}`, state),
    consentRequired,
    notifyApproval: true,
    notifyAlbum: false,
  };
}

// The Admin's screens: settings, invites, venue QRs, attendees and join requests.

// A real token is 43 URL-safe characters (shared-types InviteToken).
export const INVITE_TOKENS = {
  guest: 'catalogGuestInviteToken0000000000000000000A',
  photographer: 'catalogPhotographerInviteToken000000000000B',
} as const;

export function settings(state: CatalogState) {
  const empty = state === 'empty';
  return {
    name: 'Ayesha & Bilal',
    description: 'Three days in Karachi: Mehndi, Nikah and Walima.',
    approvalMode: 'manual' as const,
    cover: image('cover', `events/${IDS.event}/cover`, state),
    pendingCount: empty ? 0 : 2,
    pendingPhotographers: empty ? [] : ['Zain Malik'],
  };
}

export function invites() {
  return [
    { id: id(0x700), role: 'guest' as const, token: INVITE_TOKENS.guest, code: 'K7MPQ3' },
    {
      id: id(0x701),
      role: 'photographer' as const,
      token: INVITE_TOKENS.photographer,
      code: 'R4TXW9',
    },
  ];
}

export function venueQrs() {
  return [HALL, LAWN].map((venue, i) => ({
    venueId: venue.id,
    venueName: venue.name,
    payload: {
      kind: 'venue_check_in' as const,
      version: 1 as const,
      venueId: venue.id,
      secret: String(i + 1).repeat(64),
    },
  }));
}

// Bilal, the Photographer, has checked in nowhere. Check-in applies to Guests only, so his sheet
// reads "Check-in not required" whatever his record says.
export function attendees(role: CatalogRole, state: CatalogState) {
  const checkedIn = { everySubEvent: false, subEventIds: [IDS.mehndi, IDS.nikah] };
  const nowhere = { everySubEvent: false, subEventIds: [] };
  const members = [
    { userId: IDS.me, role: role as MembershipRole, verification: checkedIn },
    { userId: IDS.ayesha, role: 'admin' as MembershipRole, verification: checkedIn },
    { userId: IDS.bilal, role: 'photographer' as MembershipRole, verification: nowhere },
  ] as const;
  return members.map(({ userId, role: memberRole, verification }) => ({
    userId,
    fullName: PEOPLE[userId].fullName,
    role: memberRole,
    requestedAt: at('2026-11-20T12:00:00Z'),
    accessVersion: `${userId}:1`,
    avatar: image(PEOPLE[userId].avatar, `avatars/${userId}`, state),
    verification,
  }));
}

export function pendingRequests() {
  const waiting = [
    { userId: id(0x403), fullName: 'Zain Malik', role: 'photographer' as const, minutes: 40 },
    { userId: id(0x404), fullName: 'Fatima Siddiqui', role: 'guest' as const, minutes: 15 },
  ];
  return waiting.map((person) => ({
    userId: person.userId,
    fullName: person.fullName,
    role: person.role,
    requestedAt: new Date(FROZEN_NOW - person.minutes * 60_000).toISOString(),
    accessVersion: `${person.userId}:1`,
    avatar: null,
  }));
}

// The request the viewer is waiting on, for Join Pending.
export function joinRequests() {
  return [
    {
      eventId: IDS.pendingEvent,
      eventName: 'Hira & Usman',
      role: 'guest' as const,
      requestedAt: new Date(FROZEN_NOW - 20 * 60_000).toISOString(),
    },
  ];
}

// What an invite resolves to, for Invite and Join Confirm.
export function invitePreview(state: CatalogState) {
  return {
    role: 'guest' as const,
    event: {
      id: IDS.event,
      name: 'Ayesha & Bilal',
      cover: image('cover', `events/${IDS.event}/cover`, state),
      startsAt: SUB_EVENTS[0].startsAt,
      endsAt: SUB_EVENTS[2].endsAt,
      venueNames: [LAWN.name, HALL.name],
    },
    membership: null,
  };
}

// Blur regions and the review queue: Ayesha drew one region on photo 4, and two people flagged
// photo 5.
function region(n: number) {
  return {
    id: id(0x800 + n),
    x: 0.3,
    y: 0.2,
    width: 0.25,
    height: 0.2,
    drawnBy: { userId: IDS.ayesha, fullName: PEOPLE[IDS.ayesha].fullName },
    createdAt: at('2026-12-12T10:15:00Z'),
  };
}

export function blurRegions(n: number) {
  return n === 4 ? [region(4)] : [];
}

export function flaggedPhotos(state: CatalogState) {
  const photo = albumMedia(state).find((item) => item.id === mediaId(5));
  if (!photo) throw new Error('The catalog has no photo 5.');
  return [
    {
      media: photo,
      subEventName: 'Nikah',
      flagCount: 2,
      latestFlaggedAt: at('2026-12-12T10:22:00Z'),
    },
  ];
}

export function reviewBlurRegions(state: CatalogState) {
  const photo = PHOTOS[3];
  return [
    {
      region: region(4),
      media: {
        id: mediaId(4),
        width: photo.width,
        height: photo.height,
        variantVersion: version(photo, state),
      },
    },
  ];
}

// Reference photos (spec §4.11): one accepted, so Do Not Publish can be switched on (root
// invariant 8), and one the worker rejected for holding two faces.
export function references(state: CatalogState) {
  const accepted = id(0x900);
  const rejected = id(0x901);
  return [
    {
      id: accepted,
      status: 'accepted' as const,
      rejectReason: null,
      image: image('avatar-1', `references/${accepted}`, state),
      createdAt: at('2026-12-10T08:00:00Z'),
    },
    {
      id: rejected,
      status: 'rejected' as const,
      rejectReason: 'multiple_faces' as const,
      image: image('photo-3', `references/${rejected}`, state),
      createdAt: at('2026-12-10T08:05:00Z'),
    },
  ];
}
