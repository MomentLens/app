import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { PRIVACY_POLICY_VERSION } from '@momentlens/shared-types';
import type {
  AcceptConsentRequest,
  AcceptConsentResponse,
  CreateAvatarUploadResponse,
  ProfileResponse,
  SetAvatarResponse,
  UpdateProfileRequest,
  UpdateProfileResponse,
} from '@momentlens/shared-types';

import { isForeignKeyViolation } from '../db/sql';
import type { Sql } from '../db/sql';
import { avatarKey } from '../lib/keys';
import type { ObjectExists, PresignGet, PresignPut } from '../lib/r2';
import { ApiError } from '../middleware/errors';
import { presignAvatar } from './avatar';
import type { AvatarOwner } from './avatar';

export interface ProfileRecord extends AvatarOwner {
  fullName: string;
  notifyApproval: boolean;
  notifyAlbum: boolean;
}

// Reads one user's profile. Null when the user has no profile row.
export type FindProfile = (userId: string) => Promise<ProfileRecord | null>;

// Updates one user's notification toggles on public.profile. Null when the user has no profile row.
export type UpdateProfile = (
  userId: string,
  patch: UpdateProfileRequest,
) => Promise<UpdateProfileResponse | null>;

// The rows as selected below. Parsed rather than cast, so a renamed column fails here loudly
// instead of reaching a response as undefined.
const ProfileRow = z.object({
  full_name: z.string(),
  avatar_key: z.string().nullable(),
  notify_approval: z.boolean(),
  notify_album: z.boolean(),
});

export function createFindProfile(sql: Sql): FindProfile {
  return async (userId) => {
    const [profileRow] = await sql`
      select full_name, avatar_key, notify_approval, notify_album
      from public.profile
      where user_id = ${userId}`;
    if (profileRow === undefined) {
      return null;
    }
    const row = ProfileRow.parse(profileRow);
    return {
      userId,
      fullName: row.full_name,
      avatarKey: row.avatar_key,
      // ProfileResponse is always the caller's own profile, never event-scoped (D-129, D-183).
      dnpActive: false,
      notifyApproval: row.notify_approval,
      notifyAlbum: row.notify_album,
    };
  };
}

const NotifyRow = z.object({ notify_approval: z.boolean(), notify_album: z.boolean() });

export function createUpdateProfile(sql: Sql): UpdateProfile {
  return async (userId, patch) => {
    const rows = await sql`
      update public.profile
      set
        notify_approval = coalesce(${patch.notifyApproval ?? null}, notify_approval),
        notify_album = coalesce(${patch.notifyAlbum ?? null}, notify_album)
      where user_id = ${userId}
      returning notify_approval, notify_album`;
    const [row] = rows;
    if (row === undefined) {
      return null;
    }
    const parsed = NotifyRow.parse(row);
    return {
      notifyApproval: parsed.notify_approval,
      notifyAlbum: parsed.notify_album,
    };
  };
}

// What a consent insert did. `repeated` found the row there already. `no_account` is a valid
// token whose account was deleted since it was issued.
export type AcceptConsentResult = 'created' | 'repeated' | 'no_account';

// The consent table, one row per account and policy version accepted (arch:consent, D-161). It
// checks nothing about who asks: every caller passes the user from the verified token.
export interface ConsentStore {
  // Whether this user has a row for exactly this version.
  accepted(userId: string, version: number): Promise<boolean>;
  accept(userId: string, version: number): Promise<AcceptConsentResult>;
}

export function createConsentStore(sql: Sql): ConsentStore {
  return {
    async accepted(userId, version) {
      // One read by the primary key.
      const rows = await sql`
        select policy_version from public.consent
        where user_id = ${userId} and policy_version = ${version}`;
      return rows.length > 0;
    },

    async accept(userId, version) {
      // The key makes a second acceptance a conflict, which this insert skips, so a repeat keeps
      // the first row and its accepted_at, and returns no row.
      const rows = await sql`
        insert into public.consent (user_id, policy_version)
        values (${userId}, ${version})
        on conflict (user_id, policy_version) do nothing
        returning policy_version`.catch((error: unknown) => {
        // The caller's account no longer exists, deleted within its token's hour.
        if (isForeignKeyViolation(error, 'consent_user_id_fkey')) {
          return null;
        }
        throw error;
      });
      if (rows === null) {
        return 'no_account';
      }
      const parsed = z.array(z.object({ policy_version: z.literal(version) })).parse(rows);
      if (parsed.length > 1) {
        throw new Error(`The consent insert returned ${parsed.length} rows, expected at most 1`);
      }
      return parsed.length === 1 ? 'created' : 'repeated';
    },
  };
}

// GET /profiles/me. The caller is the owner, so presignAvatar returns their photo whether or not
// Do Not Publish is active. It still gets the real flag, so this call stays correct if copied
// into an endpoint that returns someone else. consentRequired reads the caller's own row for the
// current version and nobody else's (spec §4.18, D-161).
export async function getOwnProfile(
  findProfile: FindProfile,
  consent: ConsentStore,
  presignGet: PresignGet,
  userId: string,
): Promise<ProfileResponse | null> {
  const [record, accepted] = await Promise.all([
    findProfile(userId),
    consent.accepted(userId, PRIVACY_POLICY_VERSION),
  ]);
  if (record === null) {
    return null;
  }
  return {
    userId: record.userId,
    fullName: record.fullName,
    avatar: await presignAvatar(record, userId, presignGet),
    consentRequired: !accepted,
    notifyApproval: record.notifyApproval,
    notifyAlbum: record.notifyAlbum,
  };
}

// PATCH /profiles/me. Updates the caller's notification toggles on profile (spec §4.19, D-105,
// D-140, D-183).
export async function updateOwnProfile(
  updateProfile: UpdateProfile,
  userId: string,
  request: UpdateProfileRequest,
): Promise<UpdateProfileResponse> {
  const updated = await updateProfile(userId, request);
  if (updated === null) {
    throw new ApiError('no_session', 'No profile for this account');
  }
  return updated;
}

// POST /profiles/me/consent (D-161). The contract has already refused any version but the current
// one. `created` is false for a repeat, which answers as the first call did. Only the app checks
// consent; no other endpoint reads it (spec §4.18).
export async function acceptConsent(
  consent: ConsentStore,
  userId: string,
  request: AcceptConsentRequest,
): Promise<{ created: boolean; response: AcceptConsentResponse }> {
  const result = await consent.accept(userId, request.policyVersion);
  if (result === 'no_account') {
    // As GET /profiles/me does for an account deleted within the token's hour.
    throw new ApiError('no_session', 'No account for this session');
  }
  return {
    created: result === 'created',
    response: { policyVersion: request.policyVersion },
  };
}

// Writes profile.avatar_key and nothing else: a profile photo is never a reference, so it creates no
// subject and queues no job (D-141). False when the user has no profile row.
export type SetAvatar = (userId: string, key: string) => Promise<boolean>;

export function createSetAvatar(sql: Sql): SetAvatar {
  return async (userId, key) => {
    // One update by the primary key. profile_avatar_key_check refuses a key outside this user's
    // folder, as a second guard behind avatarKey.
    const rows = await sql`
      update public.profile set avatar_key = ${key}
      where user_id = ${userId}
      returning user_id`;
    return rows.length > 0;
  };
}

// POST /profiles/me/avatar-upload. A presigned PUT for a new key in the caller's folder, and
// nothing written: the avatar changes only when PUT /profiles/me/avatar finds the object.
export async function startAvatarUpload(
  presignPut: PresignPut,
  userId: string,
): Promise<CreateAvatarUploadResponse> {
  const uploadId = randomUUID();
  return { uploadId, uploadUrl: await presignPut(avatarKey(userId, uploadId), 'image/jpeg') };
}

// PUT /profiles/me/avatar. The key is built from the caller and the uploadId, never read from the
// client (root invariant 12), so another user's uploadId names an object in the caller's own
// folder, which is not there. The replaced photo's object stays in R2, as a replaced cover's does.
export async function setOwnAvatar(
  setAvatar: SetAvatar,
  objectExists: ObjectExists,
  presignGet: PresignGet,
  userId: string,
  uploadId: string,
): Promise<SetAvatarResponse> {
  const key = avatarKey(userId, uploadId);
  if (!(await objectExists(key))) {
    throw new ApiError('upload_missing', 'No profile photo has been uploaded for this uploadId');
  }
  if (!(await setAvatar(userId, key))) {
    // As GET /profiles/me does for an account deleted within the token's hour.
    throw new ApiError('no_session', 'No profile for this account');
  }
  // The caller is the owner, so Do Not Publish never hides their own photo from them (D-109).
  return { avatar: { url: await presignGet(key), cacheKey: key } };
}
