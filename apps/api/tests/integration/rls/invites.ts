// RLS and SQL tests for invites, joins, attendees, manual check-in, and pending approvals.
import { randomBytes, randomUUID } from 'node:crypto';

import { describe, expect } from '@jest/globals';

import { InviteToken, SHORTCODE_ALPHABET } from '@momentlens/shared-types';

import { uploadKeys } from '../../../src/lib/keys';
import {
  accessVersion,
  attendeeMutationParams,
  createAttendeeStore,
} from '../../../src/services/attendees';
import { MAX_ACTIVE_GUESTS } from '../../../src/services/events';
import { createInviteManagementStore, createInviteStore } from '../../../src/services/invites';
import { createJoinRequestStore, requestTargetsParam } from '../../../src/services/join-requests';
import type { RequestTarget } from '../../../src/services/join-requests';
import { createMediaStore, UPLOAD_LIMITS } from '../../../src/services/media';
import type { NewUpload } from '../../../src/services/media';
import { it } from './harness';
import type { RlsEventHarness } from './harness';

export function registerInviteRlsTests(ctx: RlsEventHarness): void {
  const {
    db,
    admin,
    anon,
    createNamedUser,
    signedInClient,
    store,
    HOUR,
    T0,
    iso,
    subEvent,
    request,
    create,
    createdEvent,
    addMember,
  } = ctx;

  describe('invite, join_event and join requests', () => {
    const invites = createInviteStore(db);

    interface InviteRow {
      id: string;
      role: string;
      token: string;
      shortcode: string;
    }

    interface MembershipRow {
      role: string;
      status: string;
      admin_verified_at: string | null;
      requested_at: string;
    }

    function newToken(): string {
      return randomBytes(32).toString('base64url');
    }

    function newCode(): string {
      return Array.from(randomBytes(6), (byte) => SHORTCODE_ALPHABET[byte % 31]).join('');
    }

    // The event's one live Guest invite and one live Photographer invite.
    async function liveInvites(eventId: string) {
      const result = await admin
        .from('invite')
        .select('id, role, token, shortcode')
        .eq('event_id', eventId)
        .is('revoked_at', null);
      expect(result.error).toBeNull();
      const rows = (result.data ?? []) as InviteRow[];
      const guest = rows.find((r) => r.role === 'guest');
      const photographer = rows.find((r) => r.role === 'photographer');
      if (rows.length !== 2 || guest === undefined || photographer === undefined) {
        throw new Error(`expected one live invite per role, got ${JSON.stringify(rows)}`);
      }
      return { guest, photographer };
    }

    async function membershipRow(eventId: string, userId: string): Promise<MembershipRow | null> {
      const result = await admin
        .from('membership')
        .select('role, status, admin_verified_at, requested_at')
        .eq('event_id', eventId)
        .eq('user_id', userId)
        .maybeSingle();
      expect(result.error).toBeNull();
      return result.data;
    }

    async function setEvent(eventId: string, fields: Record<string, unknown>) {
      const result = await admin.from('event').update(fields).eq('id', eventId);
      expect(result.error).toBeNull();
    }

    async function activeGuests(eventId: string) {
      const result = await admin
        .from('membership')
        .select('id', { count: 'exact', head: true })
        .eq('event_id', eventId)
        .eq('role', 'guest')
        .eq('status', 'active');
      expect(result.error).toBeNull();
      return result.count;
    }

    describe('S-05 invite management', () => {
      const management = createInviteManagementStore(db);

      it('refuses another Admin, wrong roles and inactive or absent members without writes', async () => {
        const owner = await createNamedUser();
        const outsider = await createNamedUser();
        const event = await createdEvent(owner.id);
        await createdEvent(outsider.id);
        const before = await liveInvites(event.id);
        for (const [role, status, outcome] of [
          ['guest', 'active', 'wrong_role'],
          ['photographer', 'active', 'wrong_role'],
          ['guest', 'pending', 'not_member'],
          ['guest', 'blocked', 'not_member'],
          ['guest', 'removed', 'not_member'],
        ] as const) {
          const actor = await createNamedUser();
          const inserted = await admin
            .from('membership')
            .insert({ event_id: event.id, user_id: actor.id, role, status });
          expect(inserted.error).toBeNull();
          await expect(management.list(event.id, actor.id)).resolves.toEqual({ outcome });
          await expect(
            management.regenerate(event.id, actor.id, {
              role: 'guest',
              expectedInviteId: before.guest.id,
            }),
          ).resolves.toEqual({ outcome });
        }
        for (const actor of [outsider.id, randomUUID()]) {
          await expect(management.list(event.id, actor)).resolves.toEqual({
            outcome: 'not_member',
          });
          await expect(
            management.regenerate(event.id, actor, {
              role: 'guest',
              expectedInviteId: before.guest.id,
            }),
          ).resolves.toEqual({ outcome: 'not_member' });
        }
        expect(await liveInvites(event.id)).toEqual(before);
      });

      it('refuses direct management RPCs and invite reads for anon and authenticated clients', async () => {
        const owner = await createNamedUser();
        const event = await createdEvent(owner.id);
        const before = await liveInvites(event.id);
        for (const client of [anon, await signedInClient(owner)]) {
          for (const [name, params] of [
            ['list_event_invites', { p_event_id: event.id, p_actor_id: owner.id }],
            [
              'regenerate_event_invite',
              {
                p_event_id: event.id,
                p_actor_id: owner.id,
                p_role: 'guest',
                p_expected_invite_id: before.guest.id,
              },
            ],
          ] as const) {
            const result = await client.rpc(name, params);
            expect(result.error?.code).toBe('42501');
          }
          const read = await client.from('invite').select('*').eq('event_id', event.id);
          expect(read.error).toBeNull();
          expect(read.data).toEqual([]);
        }
        expect(await liveInvites(event.id)).toEqual(before);
      });

      it('refuses stale, cross-event and cross-role expected ids without replacing anything', async () => {
        const owner = await createNamedUser();
        const event = await createdEvent(owner.id);
        const other = await createdEvent(owner.id);
        const before = await liveInvites(event.id);
        const foreign = await liveInvites(other.id);
        for (const id of [randomUUID(), foreign.guest.id, before.photographer.id]) {
          await expect(
            management.regenerate(event.id, owner.id, { role: 'guest', expectedInviteId: id }),
          ).resolves.toEqual({ outcome: 'invite_changed' });
        }
        expect(await liveInvites(event.id)).toEqual(before);
        expect(await liveInvites(other.id)).toEqual(foreign);
      });

      it('replaces token and code together, preserves memberships and the other role, and kills old credentials', async () => {
        const owner = await createNamedUser();
        const joiner = await createNamedUser();
        const event = await createdEvent(owner.id);
        const before = await liveInvites(event.id);
        const membership = await membershipRow(event.id, owner.id);
        const result = await management.regenerate(event.id, owner.id, {
          role: 'guest',
          expectedInviteId: before.guest.id,
        });
        expect(result.outcome).toBe('regenerated');
        const after = await liveInvites(event.id);
        expect(after.guest.id).not.toBe(before.guest.id);
        expect(after.guest.token).not.toBe(before.guest.token);
        expect(after.guest.shortcode).not.toBe(before.guest.shortcode);
        expect(after.photographer).toEqual(before.photographer);
        expect(await membershipRow(event.id, owner.id)).toEqual(membership);
        await expect(
          management.regenerate(event.id, owner.id, {
            role: 'guest',
            expectedInviteId: before.guest.id,
          }),
        ).resolves.toEqual({ outcome: 'invite_changed' });
        for (const lookup of [{ token: before.guest.token }, { code: before.guest.shortcode }]) {
          await expect(invites.resolve(lookup, null)).resolves.toBeNull();
          await expect(invites.join(joiner.id, lookup, MAX_ACTIVE_GUESTS)).resolves.toEqual({
            outcome: 'dead',
          });
        }
        await expect(
          invites.join(joiner.id, { token: after.guest.token }, MAX_ACTIVE_GUESTS),
        ).resolves.toMatchObject({
          outcome: 'created',
          membership: { role: 'guest', status: 'active' },
        });
      });

      it('gives concurrent rotations one winner and permits independent role rotations', async () => {
        const owner = await createNamedUser();
        const event = await createdEvent(owner.id);
        const before = await liveInvites(event.id);
        const results = await Promise.all(
          [0, 1].map(() =>
            management.regenerate(event.id, owner.id, {
              role: 'guest',
              expectedInviteId: before.guest.id,
            }),
          ),
        );
        expect(results.map((r) => r.outcome).sort()).toEqual(['invite_changed', 'regenerated']);
        const current = await liveInvites(event.id);
        const independent = await Promise.all(
          ['guest', 'photographer'].map((role) =>
            management.regenerate(event.id, owner.id, {
              role: role as 'guest' | 'photographer',
              expectedInviteId: current[role as 'guest' | 'photographer'].id,
            }),
          ),
        );
        expect(independent.map((r) => r.outcome)).toEqual(['regenerated', 'regenerated']);
      });

      it('serializes rotation with joining and keeps a join that won the lock', async () => {
        const owner = await createNamedUser();
        const joiner = await createNamedUser();
        const event = await createdEvent(owner.id);
        const before = await liveInvites(event.id);
        const [rotation, join] = await Promise.all([
          management.regenerate(event.id, owner.id, {
            role: 'guest',
            expectedInviteId: before.guest.id,
          }),
          invites.join(joiner.id, { token: before.guest.token }, MAX_ACTIVE_GUESTS),
        ]);
        expect(rotation.outcome).toBe('regenerated');
        expect(['dead', 'created']).toContain(join.outcome);
        expect(await membershipRow(event.id, joiner.id)).toEqual(
          join.outcome === 'dead'
            ? null
            : expect.objectContaining({ role: 'guest', status: 'active' }),
        );
        await expect(
          invites.join(joiner.id, { code: before.guest.shortcode }, MAX_ACTIVE_GUESTS),
        ).resolves.toEqual({ outcome: 'dead' });
      });

      it('allows archived management, refuses archived joins and deleted management, and never repairs missing invites', async () => {
        const owner = await createNamedUser();
        const event = await createdEvent(owner.id);
        const before = await liveInvites(event.id);
        await setEvent(event.id, { archived_at: new Date().toISOString() });
        expect((await management.list(event.id, owner.id)).outcome).toBe('listed');
        const result = await management.regenerate(event.id, owner.id, {
          role: 'guest',
          expectedInviteId: before.guest.id,
        });
        if (result.outcome !== 'regenerated') throw new Error('Expected archived replacement');
        await expect(invites.resolve({ token: result.invite.token }, null)).resolves.toBeNull();
        await expect(
          invites.join(owner.id, { code: result.invite.code }, MAX_ACTIVE_GUESTS),
        ).resolves.toEqual({ outcome: 'dead' });
        expect(
          (await admin.from('invite').delete().eq('id', before.photographer.id)).error,
        ).toBeNull();
        await expect(management.list(event.id, owner.id)).resolves.toEqual({
          outcome: 'internal_error',
        });
        const missing = await admin
          .from('invite')
          .select('id')
          .eq('event_id', event.id)
          .is('revoked_at', null);
        expect(missing.error).toBeNull();
        expect(missing.data).toHaveLength(1);
        // Restore this fixture before the existing backfill test checks every event's roles.
        expect(
          (await admin.rpc('issue_invite', { p_event_id: event.id, p_role: 'photographer' })).error,
        ).toBeNull();
        await setEvent(event.id, { deleted_at: new Date().toISOString() });
        for (const id of [event.id, randomUUID()]) {
          await expect(management.list(id, owner.id)).resolves.toEqual({ outcome: 'not_found' });
          await expect(
            management.regenerate(id, owner.id, {
              role: 'guest',
              expectedInviteId: result.invite.id,
            }),
          ).resolves.toEqual({ outcome: 'not_found' });
        }
      });
    });

    it('gives each new event one live Guest and one Photographer invite, and a repeat adds none', async () => {
      const a = await createNamedUser();
      const body = request();
      const event = await createdEvent(a.id, body);
      const { guest, photographer } = await liveInvites(event.id);
      for (const invite of [guest, photographer]) {
        expect(InviteToken.safeParse(invite.token).success).toBe(true);
        expect(invite.shortcode).toMatch(new RegExp(`^[${SHORTCODE_ALPHABET}]{6}$`));
      }
      expect(guest.token).not.toBe(photographer.token);
      expect(guest.shortcode).not.toBe(photographer.shortcode);

      await expect(create(a.id, body)).resolves.toMatchObject({ outcome: 'repeated' });
      const all = await admin
        .from('invite')
        .select('id', { count: 'exact', head: true })
        .eq('event_id', event.id);
      expect(all.count).toBe(2);
    });

    it('keeps one live invite per role, and every token and code unique, revoked ones included', async () => {
      const a = await createNamedUser();
      const [event, other] = [await createdEvent(a.id), await createdEvent(a.id)];
      const { guest } = await liveInvites(event.id);

      const second = await admin
        .from('invite')
        .insert({ event_id: event.id, role: 'guest', token: newToken(), shortcode: newCode() });
      expect(second.error?.code).toBe('23505');

      // Revoke and regenerate, as S-05's share screen will (arch:invite).
      const revokedAt = new Date().toISOString();
      await admin.from('invite').update({ revoked_at: revokedAt }).eq('id', guest.id);
      const regenerated = await admin
        .from('invite')
        .insert({ event_id: event.id, role: 'guest', token: newToken(), shortcode: newCode() });
      expect(regenerated.error).toBeNull();

      // A revoked code or token is never issued again, to this event or another.
      for (const taken of [
        { token: guest.token, shortcode: newCode() },
        { token: newToken(), shortcode: guest.shortcode },
      ]) {
        const reused = await admin
          .from('invite')
          .insert({ event_id: other.id, role: 'guest', revoked_at: revokedAt, ...taken });
        expect(reused.error?.code).toBe('23505');
      }

      for (const bad of [
        { role: 'admin', token: newToken(), shortcode: newCode() },
        { role: 'guest', token: newToken().slice(1), shortcode: newCode() },
        { role: 'guest', token: `${newToken().slice(1)}+`, shortcode: newCode() },
        { role: 'guest', token: newToken(), shortcode: newCode().toLowerCase() },
        { role: 'guest', token: newToken(), shortcode: 'AB3K7O' },
        { role: 'guest', token: newToken(), shortcode: 'AB3K7' },
      ]) {
        const refused = await admin
          .from('invite')
          .insert({ event_id: other.id, revoked_at: revokedAt, ...bad });
        expect(refused.error?.code).toBe('23514');
      }
    });

    // The events are read before their invites, because create_event writes both in one
    // transaction and other tests create events meanwhile: read the other way round, an event
    // created between the two reads would have no invites. Another run's cleanup may delete an
    // event between them, so an event missing an invite is read again before it counts.
    it('has a Guest and a Photographer invite for every event, the ones older than S-03 included', async () => {
      const eventRows = await admin.from('event').select('id');
      expect(eventRows.error).toBeNull();
      const ids = ((eventRows.data ?? []) as { id: string }[]).map((e) => e.id);
      const issued = new Set<string>();
      for (let start = 0; start < ids.length; start += 100) {
        const inviteRows = await admin
          .from('invite')
          .select('event_id, role')
          .in('event_id', ids.slice(start, start + 100));
        expect(inviteRows.error).toBeNull();
        for (const i of (inviteRows.data ?? []) as { event_id: string; role: string }[]) {
          issued.add(`${i.event_id}:${i.role}`);
        }
      }
      const missing: string[] = [];
      for (const id of ids) {
        if (issued.has(`${id}:guest`) && issued.has(`${id}:photographer`)) continue;
        const event = await admin.from('event').select('id').eq('id', id).maybeSingle();
        expect(event.error).toBeNull();
        if (event.data !== null) missing.push(id);
      }
      expect(missing).toEqual([]);
    });

    it('previews a live invite by token and by code, venue names in the order their first sub-event starts', async () => {
      const [a, b] = [await createNamedUser(), await createNamedUser()];
      const event = await createdEvent(a.id);
      const { guest, photographer } = await liveInvites(event.id);
      // Mehndi at Family Home starts first. Pearl Continental holds two sub-events and is named once.
      const preview = {
        role: 'guest',
        event: {
          id: event.id,
          name: 'RLS Test Wedding',
          coverKey: null,
          startsAt: iso(T0),
          endsAt: iso(T0 + 52 * HOUR),
          venueNames: ['Family Home', 'Pearl Continental'],
        },
        membership: null,
      };
      await expect(invites.resolve({ token: guest.token }, null)).resolves.toEqual(preview);
      await expect(invites.resolve({ code: guest.shortcode }, b.id)).resolves.toEqual(preview);
      await expect(invites.resolve({ token: photographer.token }, a.id)).resolves.toEqual({
        ...preview,
        role: 'photographer',
        membership: { role: 'admin', status: 'active' },
      });

      const key = `events/${event.id}/cover_${randomUUID()}.jpg`;
      const publicKey = `events/${event.id}/cover_public_v1_a1b2c3d4e5f6.jpg`;
      await setEvent(event.id, { cover_key: key });
      // Invite preview never exposes an unprocessed cover (D-213).
      await expect(invites.resolve({ token: guest.token }, null)).resolves.toMatchObject({
        event: { coverKey: null },
      });
      await setEvent(event.id, {
        cover_public_key: publicKey,
        cover_version: 1,
        cover_processed_at: new Date().toISOString(),
      });
      await expect(invites.resolve({ token: guest.token }, null)).resolves.toMatchObject({
        event: { coverKey: publicKey },
      });
    });

    it('treats an unknown, revoked, deleted-event or archived-event invite as dead, for a lookup and a join alike', async () => {
      const [a, b] = [await createNamedUser(), await createNamedUser()];
      const unknown = { token: newToken() };
      await expect(invites.resolve(unknown, b.id)).resolves.toBeNull();
      await expect(invites.join(b.id, unknown, MAX_ACTIVE_GUESTS)).resolves.toEqual({
        outcome: 'dead',
      });

      const revoked = await createdEvent(a.id);
      const revokedInvites = await liveInvites(revoked.id);
      await admin
        .from('invite')
        .update({ revoked_at: new Date().toISOString() })
        .eq('id', revokedInvites.guest.id);

      const deleted = await createdEvent(a.id);
      await setEvent(deleted.id, { deleted_at: new Date().toISOString() });
      const archived = await createdEvent(a.id);
      await setEvent(archived.id, { archived_at: new Date().toISOString() });

      const dead = [
        { eventId: revoked.id, invite: revokedInvites.guest },
        { eventId: deleted.id, invite: (await liveInvites(deleted.id)).guest },
        { eventId: archived.id, invite: (await liveInvites(archived.id)).photographer },
      ];
      for (const { eventId, invite } of dead) {
        for (const lookup of [{ token: invite.token }, { code: invite.shortcode }]) {
          // The event's own Admin gets nothing either.
          await expect(invites.resolve(lookup, a.id)).resolves.toBeNull();
          await expect(invites.join(b.id, lookup, MAX_ACTIVE_GUESTS)).resolves.toEqual({
            outcome: 'dead',
          });
        }
        await expect(membershipRow(eventId, b.id)).resolves.toBeNull();
      }

      // Revoking the Guest Link leaves the Photographer Link live.
      await expect(
        invites.resolve({ token: revokedInvites.photographer.token }, null),
      ).resolves.toMatchObject({ role: 'photographer' });
    });

    it('lets a past event that is not archived be joined', async () => {
      const [a, b] = [await createNamedUser(), await createNamedUser()];
      const now = Date.now();
      const event = await createdEvent(
        a.id,
        request({
          venues: [{ name: 'Pearl Continental', lat: 31.5546, lng: 74.3572 }],
          subEvents: [
            subEvent({
              name: 'Walima',
              startsAt: iso(now - 48 * HOUR),
              endsAt: iso(now - 44 * HOUR),
              venueIndex: 0,
            }),
          ],
        }),
      );
      const { guest } = await liveInvites(event.id);
      await expect(invites.join(b.id, { token: guest.token }, MAX_ACTIVE_GUESTS)).resolves.toEqual({
        outcome: 'created',
        membership: { role: 'guest', status: 'active' },
      });
    });

    it("joins an auto event as active and a manual one as pending, with the link's role", async () => {
      const [a, g, p] = [await createNamedUser(), await createNamedUser(), await createNamedUser()];
      const auto = await createdEvent(a.id);
      const manual = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      const autoInvites = await liveInvites(auto.id);
      const manualInvites = await liveInvites(manual.id);

      await expect(
        invites.join(g.id, { token: autoInvites.guest.token }, MAX_ACTIVE_GUESTS),
      ).resolves.toEqual({ outcome: 'created', membership: { role: 'guest', status: 'active' } });
      await expect(
        invites.join(p.id, { code: autoInvites.photographer.shortcode }, MAX_ACTIVE_GUESTS),
      ).resolves.toEqual({
        outcome: 'created',
        membership: { role: 'photographer', status: 'active' },
      });
      await expect(
        invites.join(g.id, { token: manualInvites.guest.token }, MAX_ACTIVE_GUESTS),
      ).resolves.toEqual({
        outcome: 'created',
        membership: { role: 'guest', status: 'pending' },
      });

      const row = await membershipRow(manual.id, g.id);
      expect(row).toMatchObject({ role: 'guest', status: 'pending', admin_verified_at: null });
      const requestedAt = Date.parse(row?.requested_at ?? '');
      expect(Math.abs(requestedAt - Date.now())).toBeLessThan(5 * 60 * 1000);

      await expect(store.listForMember(g.id)).resolves.toEqual([
        { ...auto, role: 'guest', lastViewedAt: null, latestActivityAt: null },
      ]);
      await expect(store.listJoinRequests(g.id)).resolves.toEqual([
        {
          eventId: manual.id,
          eventName: 'RLS Test Wedding',
          role: 'guest',
          requestedAt: new Date(requestedAt).toISOString(),
        },
      ]);
    });

    it("returns a member's row unchanged on a repeat, whichever link they open", async () => {
      const [a, p, r] = [await createNamedUser(), await createNamedUser(), await createNamedUser()];
      const event = await createdEvent(a.id);
      const { guest, photographer } = await liveInvites(event.id);
      await addMember(event.id, p.id, 'photographer', 'active');

      await expect(invites.join(a.id, { token: guest.token }, MAX_ACTIVE_GUESTS)).resolves.toEqual({
        outcome: 'member',
        membership: { role: 'admin', status: 'active' },
      });
      await expect(invites.join(p.id, { token: guest.token }, MAX_ACTIVE_GUESTS)).resolves.toEqual({
        outcome: 'member',
        membership: { role: 'photographer', status: 'active' },
      });

      await setEvent(event.id, { approval_mode: 'manual' });
      await invites.join(r.id, { token: guest.token }, MAX_ACTIVE_GUESTS);
      const requested = await membershipRow(event.id, r.id);
      await setEvent(event.id, { approval_mode: 'auto' });
      await expect(
        invites.join(r.id, { token: photographer.token }, MAX_ACTIVE_GUESTS),
      ).resolves.toEqual({ outcome: 'member', membership: { role: 'guest', status: 'pending' } });
      await expect(membershipRow(event.id, r.id)).resolves.toEqual(requested);
      await expect(membershipRow(event.id, a.id)).resolves.toMatchObject({ role: 'admin' });
      await expect(membershipRow(event.id, p.id)).resolves.toMatchObject({
        role: 'photographer',
      });
    });

    it('refuses a blocked person, and leaves their row as it was', async () => {
      const [a, b] = [await createNamedUser(), await createNamedUser()];
      const event = await createdEvent(a.id);
      const { guest, photographer } = await liveInvites(event.id);
      const inserted = await admin.from('membership').insert({
        event_id: event.id,
        user_id: b.id,
        role: 'guest',
        status: 'blocked',
        admin_verified_at: '2026-12-10T15:00:00.000Z',
      });
      expect(inserted.error).toBeNull();
      const before = await membershipRow(event.id, b.id);

      for (const lookup of [{ token: guest.token }, { code: photographer.shortcode }]) {
        await expect(invites.join(b.id, lookup, MAX_ACTIVE_GUESTS)).resolves.toEqual({
          outcome: 'blocked',
        });
      }
      await expect(membershipRow(event.id, b.id)).resolves.toEqual(before);
      await expect(invites.resolve({ token: guest.token }, b.id)).resolves.toMatchObject({
        membership: { role: 'guest', status: 'blocked' },
      });
    });

    it("lets a removed person rejoin by the approval mode, with the link's role and Force Verify cleared", async () => {
      const [a, b] = [await createNamedUser(), await createNamedUser()];
      const event = await createdEvent(a.id);
      const { guest, photographer } = await liveInvites(event.id);
      const inserted = await admin.from('membership').insert({
        event_id: event.id,
        user_id: b.id,
        role: 'guest',
        status: 'removed',
        admin_verified_at: '2026-12-10T15:00:00.000Z',
        requested_at: '2026-01-01T00:00:00.000Z',
      });
      expect(inserted.error).toBeNull();

      await expect(
        invites.join(b.id, { token: photographer.token }, MAX_ACTIVE_GUESTS),
      ).resolves.toEqual({
        outcome: 'rejoined',
        membership: { role: 'photographer', status: 'active' },
      });
      const rejoined = await membershipRow(event.id, b.id);
      expect(rejoined).toMatchObject({
        role: 'photographer',
        status: 'active',
        admin_verified_at: null,
      });
      expect(Date.parse(rejoined?.requested_at ?? '')).toBeGreaterThan(
        Date.parse('2026-01-01T00:00:00.000Z'),
      );

      await admin
        .from('membership')
        .update({ status: 'removed' })
        .eq('event_id', event.id)
        .eq('user_id', b.id);
      await setEvent(event.id, { approval_mode: 'manual' });
      await expect(
        invites.join(b.id, { code: guest.shortcode }, MAX_ACTIVE_GUESTS),
      ).resolves.toEqual({
        outcome: 'rejoined',
        membership: { role: 'guest', status: 'pending' },
      });
    });

    it('counts only active Guests toward the cap, and never caps a Photographer or a request', async () => {
      const [a, g1, x, g2, g3, p] = [
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
      ];
      const event = await createdEvent(a.id);
      const { guest, photographer } = await liveInvites(event.id);
      await addMember(event.id, g1.id, 'guest', 'active');
      await addMember(event.id, x.id, 'guest', 'pending');

      // A cap of 2: the Admin and the pending request do not count, so one place is left.
      await expect(invites.join(g2.id, { token: guest.token }, 2)).resolves.toMatchObject({
        outcome: 'created',
      });
      await expect(invites.join(g3.id, { token: guest.token }, 2)).resolves.toEqual({
        outcome: 'full',
      });
      await expect(membershipRow(event.id, g3.id)).resolves.toBeNull();
      await expect(invites.join(p.id, { token: photographer.token }, 2)).resolves.toEqual({
        outcome: 'created',
        membership: { role: 'photographer', status: 'active' },
      });

      // A manual event takes a request past the cap, which applies at approval (spec §4.17).
      await setEvent(event.id, { approval_mode: 'manual' });
      await expect(invites.join(g3.id, { token: guest.token }, 2)).resolves.toEqual({
        outcome: 'created',
        membership: { role: 'guest', status: 'pending' },
      });
      await expect(activeGuests(event.id)).resolves.toBe(2);
    });

    it("does not count another event's Guests toward the cap", async () => {
      const [a, g1, g2, g3] = [
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
      ];
      const [full, other] = [await createdEvent(a.id), await createdEvent(a.id)];
      await addMember(full.id, g1.id, 'guest', 'active');
      await addMember(full.id, g2.id, 'guest', 'active');
      const { guest } = await liveInvites(other.id);
      await expect(invites.join(g3.id, { token: guest.token }, 1)).resolves.toMatchObject({
        outcome: 'created',
      });
      await expect(activeGuests(other.id)).resolves.toBe(1);
      await expect(activeGuests(full.id)).resolves.toBe(2);
    });

    // An event can hold more Guests than the cap if the cap is ever lowered (D-142, D-226).
    it('admits nobody to an event already above the cap, and removes nobody', async () => {
      const [a, g1, g2, x] = [
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
      ];
      const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      await addMember(event.id, g1.id, 'guest', 'active');
      await addMember(event.id, g2.id, 'guest', 'active');
      await addMember(event.id, x.id, 'guest', 'pending');
      await expect(
        store.updateSettings(event.id, { approvalMode: 'auto' }, 1),
      ).resolves.toMatchObject({ outcome: 'updated', admitted: 0 });
      await expect(membershipRow(event.id, x.id)).resolves.toMatchObject({ status: 'pending' });
      const { guest } = await liveInvites(event.id);
      const late = await createNamedUser();
      await expect(invites.join(late.id, { token: guest.token }, 1)).resolves.toEqual({
        outcome: 'full',
      });
      await expect(membershipRow(event.id, late.id)).resolves.toBeNull();
      await expect(activeGuests(event.id)).resolves.toBe(2);
    });

    it('lets exactly one of two joins in when one place is left', async () => {
      const [a, g1, g2, g3] = [
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
      ];
      const event = await createdEvent(a.id);
      const { guest } = await liveInvites(event.id);
      await addMember(event.id, g1.id, 'guest', 'active');

      const results = await Promise.all([
        invites.join(g2.id, { token: guest.token }, 2),
        invites.join(g3.id, { code: guest.shortcode }, 2),
      ]);
      expect(results.map((r) => r.outcome).sort()).toEqual(['created', 'full']);
      await expect(activeGuests(event.id)).resolves.toBe(2);
    });

    it('answers no_account for a user id with no account, and joins nothing', async () => {
      const a = await createNamedUser();
      const event = await createdEvent(a.id);
      const { guest } = await liveInvites(event.id);
      await expect(
        invites.join(randomUUID(), { token: guest.token }, MAX_ACTIVE_GUESTS),
      ).resolves.toEqual({ outcome: 'no_account' });
      const count = await admin
        .from('membership')
        .select('id', { count: 'exact', head: true })
        .eq('event_id', event.id);
      expect(count.count).toBe(1);
    });

    it("cancels only the caller's own pending request, and leaves any other row alone", async () => {
      const [a, b, c] = [await createNamedUser(), await createNamedUser(), await createNamedUser()];
      const first = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      const second = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      const firstGuest = (await liveInvites(first.id)).guest;
      await invites.join(b.id, { token: firstGuest.token }, MAX_ACTIVE_GUESTS);
      await invites.join(c.id, { token: firstGuest.token }, MAX_ACTIVE_GUESTS);
      await invites.join(
        b.id,
        { token: (await liveInvites(second.id)).guest.token },
        MAX_ACTIVE_GUESTS,
      );

      await expect(invites.cancelJoinRequest(first.id, b.id)).resolves.toEqual({
        role: 'guest',
        status: 'removed',
      });
      await expect(membershipRow(first.id, b.id)).resolves.toMatchObject({ status: 'removed' });
      await expect(membershipRow(first.id, c.id)).resolves.toMatchObject({ status: 'pending' });
      await expect(membershipRow(second.id, b.id)).resolves.toMatchObject({ status: 'pending' });
      await expect(invites.cancelJoinRequest(first.id, b.id)).resolves.toEqual({
        role: 'guest',
        status: 'removed',
      });

      await expect(invites.cancelJoinRequest(first.id, a.id)).resolves.toEqual({
        role: 'admin',
        status: 'active',
      });

      // The Admin approved before the cancel arrived: the member stays.
      await admin
        .from('membership')
        .update({ status: 'active' })
        .eq('event_id', first.id)
        .eq('user_id', c.id);
      await expect(invites.cancelJoinRequest(first.id, c.id)).resolves.toEqual({
        role: 'guest',
        status: 'active',
      });
      await expect(membershipRow(first.id, c.id)).resolves.toMatchObject({ status: 'active' });
      await expect(invites.cancelJoinRequest(randomUUID(), b.id)).resolves.toBeNull();
    });

    it("lists the caller's own pending requests, and no active, blocked, removed or deleted one", async () => {
      const [a, b] = [await createNamedUser(), await createNamedUser()];
      const [pending, active, blocked, removed, deleted] = [
        await createdEvent(a.id, request({ name: 'Pending One' })),
        await createdEvent(a.id),
        await createdEvent(a.id),
        await createdEvent(a.id),
        await createdEvent(a.id),
      ];
      await addMember(pending.id, b.id, 'photographer', 'pending');
      await addMember(active.id, b.id, 'guest', 'active');
      await addMember(blocked.id, b.id, 'guest', 'blocked');
      await addMember(removed.id, b.id, 'guest', 'removed');
      await addMember(deleted.id, b.id, 'guest', 'pending');
      await setEvent(deleted.id, { deleted_at: new Date().toISOString() });

      const row = await membershipRow(pending.id, b.id);
      await expect(store.listJoinRequests(b.id)).resolves.toEqual([
        {
          eventId: pending.id,
          eventName: 'Pending One',
          role: 'photographer',
          requestedAt: new Date(row?.requested_at ?? '').toISOString(),
        },
      ]);
      await expect(store.listJoinRequests(a.id)).resolves.toEqual([]);
    });
  });

  describe('attendee management (D-143)', () => {
    const attendees = createAttendeeStore(db);
    const invites = createInviteStore(db);
    const page = { search: '', role: null, subEventId: null, checkIn: null, after: null };
    async function row(eventId: string, userId: string) {
      const result = await admin
        .from('membership')
        .select('*')
        .eq('event_id', eventId)
        .eq('user_id', userId)
        .single();
      expect(result.error).toBeNull();
      return result.data as {
        id: string;
        access_version: number;
        role: string;
        status: string;
        requested_at: string;
        admin_verified_at: string | null;
        last_viewed_at: string | null;
      };
    }
    async function edit(eventId: string, userId: string, fields: Record<string, unknown>) {
      const result = await admin
        .from('membership')
        .update(fields)
        .eq('event_id', eventId)
        .eq('user_id', userId);
      expect(result.error).toBeNull();
    }
    async function fixture() {
      const a = await createNamedUser('Admin');
      const t = await createNamedUser('Ayesha_% Studio');
      const x = await createNamedUser('Other Member');
      const event = await createdEvent(a.id);
      await addMember(event.id, t.id, 'photographer', 'active');
      const current = await row(event.id, t.id);
      const expected = { id: current.id, version: String(current.access_version) };
      return { a, t, x, event, expected };
    }
    async function call(
      eventId: string,
      actorId: string,
      userId: string,
      action: 'role' | 'remove' | 'block',
      expected: { id: string; version: string },
      role: 'guest' | 'photographer' | null = null,
      cap = 150,
    ) {
      return attendees.mutate(eventId, actorId, userId, action, expected, role, cap);
    }

    it('rechecks every actor, event and target in all attendee RPCs without writing', async () => {
      const { a, t, x, event, expected } = await fixture();
      const other = await createdEvent(x.id);
      const before = await row(event.id, t.id);
      for (const state of [null, 'pending', 'removed', 'blocked', 'guest', 'photographer']) {
        if (state === 'pending') await addMember(event.id, x.id, 'guest', 'pending');
        else if (state !== null)
          await edit(event.id, x.id, {
            role: state === 'photographer' ? 'photographer' : 'guest',
            status: ['guest', 'photographer'].includes(state) ? 'active' : state,
          });
        const outcome = state === 'guest' || state === 'photographer' ? 'wrong_role' : 'not_member';
        await expect(attendees.list(event.id, x.id, page)).resolves.toEqual({ outcome });
        for (const action of ['role', 'remove', 'block'] as const)
          await expect(call(event.id, x.id, t.id, action, expected, 'guest')).resolves.toEqual({
            outcome,
          });
      }
      for (const action of ['role', 'remove', 'block'] as const) {
        await expect(call(other.id, x.id, t.id, action, expected, 'guest')).resolves.toEqual({
          outcome: 'not_found',
        });
        await expect(call(event.id, a.id, a.id, action, expected, 'guest')).resolves.toEqual({
          outcome: 'invalid_request',
        });
        await expect(
          call(event.id, a.id, t.id, action, { ...expected, id: randomUUID() }, 'guest'),
        ).resolves.toEqual({ outcome: 'membership_changed' });
      }
      await expect(row(event.id, t.id)).resolves.toEqual(before);
      const deleted = await admin
        .from('event')
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', event.id);
      expect(deleted.error).toBeNull();
      await expect(attendees.list(event.id, a.id, page)).resolves.toEqual({
        outcome: 'not_found',
      });
      for (const action of ['role', 'remove', 'block'] as const)
        await expect(call(event.id, a.id, t.id, action, expected, 'guest')).resolves.toEqual({
          outcome: 'not_found',
        });
    }, 120_000);

    it('lists only active names, searches literal pattern characters, orders and paginates without private columns', async () => {
      const { a, t, x, event } = await fixture();
      await addMember(event.id, x.id, 'guest', 'pending');
      const privateAvatarKey = `users/${t.id}/avatar_${randomUUID()}.jpg`;
      const privateAvatar = await admin
        .from('profile')
        .update({ avatar_key: privateAvatarKey })
        .eq('user_id', t.id);
      expect(privateAvatar.error).toBeNull();
      const dnp = await admin
        .from('membership')
        .update({ dnp_activated_at: iso(T0) })
        .eq('event_id', event.id)
        .eq('user_id', t.id);
      expect(dnp.error).toBeNull();
      const listed = await attendees.list(event.id, a.id, page);
      expect(listed).toMatchObject({ outcome: 'listed' });
      if (listed.outcome !== 'listed') throw new Error('No list');
      expect(listed.rows.map((r) => r.userId)).toEqual([a.id, t.id]);
      expect(listed.rows[1]).toMatchObject({
        fullName: 'Ayesha_% Studio',
        version: '1',
        avatarKey: privateAvatarKey,
        dnpActive: true,
      });
      expect(Object.keys(listed.rows[1]!).sort()).toEqual([
        'avatarKey',
        'dnpActive',
        'fullName',
        'id',
        'requestedAt',
        'role',
        'userId',
        'verification',
        'version',
      ]);
      await expect(
        attendees.list(event.id, a.id, { ...page, search: '_% sTuDio' }),
      ).resolves.toMatchObject({ rows: [{ userId: t.id }] });
      await expect(
        attendees.list(event.id, a.id, { ...page, search: 'absent' }),
      ).resolves.toMatchObject({ rows: [] });
      await expect(
        attendees.list(event.id, a.id, { ...page, role: 'guest' }),
      ).resolves.toMatchObject({ rows: [] });
      await expect(
        attendees.list(event.id, a.id, { ...page, after: { name: 'Admin', userId: a.id } }),
      ).resolves.toMatchObject({ rows: [{ userId: t.id }] });
      const archived = await admin
        .from('event')
        .update({ archived_at: new Date().toISOString() })
        .eq('id', event.id);
      expect(archived.error).toBeNull();
      await expect(
        attendees.list(event.id, a.id, { ...page, role: 'admin' }),
      ).resolves.toMatchObject({ rows: [{ userId: a.id }] });
    });

    it('advances versions only for access changes and guards the creator identity and Admin role', async () => {
      const { a, t, x, event, expected } = await fixture();
      const before = await row(event.id, t.id);
      await edit(event.id, t.id, {
        last_viewed_at: iso(T0),
        admin_verified_at: iso(T0),
        access_version: 800,
      });
      expect((await row(event.id, t.id)).access_version).toBe(1);
      const same = await call(event.id, a.id, t.id, 'role', expected, 'photographer');
      expect(same).toMatchObject({
        outcome: 'updated',
        membership: { accessVersion: accessVersion(expected.id, '1') },
      });
      for (const fields of [
        { role: 'guest' },
        { status: 'removed' },
        { user_id: x.id },
        { event_id: randomUUID() },
        { id: randomUUID() },
      ]) {
        const guarded = await admin
          .from('membership')
          .update(fields)
          .eq('event_id', event.id)
          .eq('user_id', a.id);
        expect(guarded.error?.code).toBe('23514');
      }
      const promoted = await admin
        .from('membership')
        .update({ role: 'admin' })
        .eq('id', expected.id);
      expect(promoted.error?.code).toBe('23514');
      const changed = await call(event.id, a.id, t.id, 'role', expected, 'guest');
      expect(changed).toMatchObject({
        outcome: 'updated',
        membership: { role: 'guest', accessVersion: accessVersion(expected.id, '2') },
      });
      await expect(call(event.id, a.id, t.id, 'role', expected, 'guest')).resolves.toEqual({
        outcome: 'membership_changed',
      });
      const after = await row(event.id, t.id);
      expect(after).toEqual({
        ...before,
        role: 'guest',
        access_version: 2,
        last_viewed_at: after.last_viewed_at,
        admin_verified_at: after.admin_verified_at,
      });
      expect(new Date(after.last_viewed_at!).toISOString()).toBe(iso(T0));
      expect(new Date(after.admin_verified_at!).toISOString()).toBe(iso(T0));
    });

    it('retains membership fields and uploads, makes lost responses stale, and protects rejoins and recreated rows', async () => {
      const { a, t, event, expected } = await fixture();
      await edit(event.id, t.id, { admin_verified_at: iso(T0), last_viewed_at: iso(T0) });
      const before = await row(event.id, t.id);
      const mediaId = randomUUID();
      const media = await admin
        .from('media')
        .insert({
          id: mediaId,
          event_id: event.id,
          uploader_user_id: t.id,
          sub_event_id: (
            await admin.from('sub_event').select('id').eq('event_id', event.id).limit(1).single()
          ).data!.id,
          content_hash: 'a'.repeat(64),
          upload_key: `${mediaId}/upload.jpg`,
          upload_thumb_key: `${mediaId}/upload_thumb.webp`,
          captured_at: iso(T0),
          uploader_role_at_upload: 'photographer',
        })
        .select('id')
        .single();
      expect(media.error).toBeNull();
      const [one, two] = await Promise.all([
        call(event.id, a.id, t.id, 'remove', expected),
        call(event.id, a.id, t.id, 'block', expected),
      ]);
      expect([one.outcome, two.outcome].sort()).toEqual(['membership_changed', 'updated']);
      const after = await row(event.id, t.id);
      expect(after).toEqual({ ...before, status: after.status, access_version: 2 });
      const retained = await admin
        .from('media')
        .select('id, deleted_at')
        .eq('id', mediaId)
        .single();
      expect(retained.error).toBeNull();
      expect(retained.data).toEqual({ id: mediaId, deleted_at: null });
      for (const action of ['role', 'remove', 'block'] as const)
        await expect(
          call(event.id, a.id, t.id, action, { id: after.id, version: '2' }, 'guest'),
        ).resolves.toEqual({ outcome: 'membership_changed' });
      await edit(event.id, t.id, { status: 'removed' });
      const link = await admin
        .from('invite')
        .select('token')
        .eq('event_id', event.id)
        .eq('role', 'guest')
        .single();
      expect(link.error).toBeNull();
      await expect(
        invites.join(t.id, { token: (link.data as { token: string }).token }, 150),
      ).resolves.toMatchObject({
        outcome: 'rejoined',
      });
      await expect(call(event.id, a.id, t.id, 'block', expected)).resolves.toEqual({
        outcome: 'membership_changed',
      });
      const rejoined = await row(event.id, t.id);
      const gone = await admin.from('membership').delete().eq('id', rejoined.id);
      expect(gone.error).toBeNull();
      await addMember(event.id, t.id, 'guest', 'active');
      await expect(
        call(event.id, a.id, t.id, 'remove', {
          id: rejoined.id,
          version: String(rejoined.access_version),
        }),
      ).resolves.toEqual({ outcome: 'membership_changed' });
    });

    it('shares the guest cap lock with conversions, joins and automatic admission', async () => {
      const { a, t, x, event, expected } = await fixture();
      await addMember(event.id, x.id, 'guest', 'active');
      const fullBefore = await row(event.id, t.id);
      await expect(call(event.id, a.id, t.id, 'role', expected, 'guest', 1)).resolves.toEqual({
        outcome: 'event_full',
      });
      await expect(row(event.id, t.id)).resolves.toEqual(fullBefore);
      const j = await createNamedUser();
      const invite = await admin
        .from('invite')
        .select('token')
        .eq('event_id', event.id)
        .eq('role', 'guest')
        .single();
      expect(invite.error).toBeNull();
      const [conversion, joined] = await Promise.all([
        call(event.id, a.id, t.id, 'role', expected, 'guest', 2),
        invites.join(j.id, { token: (invite.data as { token: string }).token }, 2),
      ]);
      expect([conversion.outcome, joined.outcome].sort()).toEqual(
        conversion.outcome === 'updated' ? ['full', 'updated'] : ['created', 'event_full'],
      );
      const count = await admin
        .from('membership')
        .select('id', { count: 'exact', head: true })
        .eq('event_id', event.id)
        .eq('role', 'guest')
        .eq('status', 'active');
      expect(count.error).toBeNull();
      expect(count.count).toBe(2);

      const manual = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      await addMember(manual.id, t.id, 'photographer', 'active');
      await addMember(manual.id, x.id, 'guest', 'pending');
      const target = await row(manual.id, t.id);
      const [converted, switched] = await Promise.all([
        call(
          manual.id,
          a.id,
          t.id,
          'role',
          { id: target.id, version: String(target.access_version) },
          'guest',
          1,
        ),
        store.updateSettings(manual.id, { approvalMode: 'auto' }, 1),
      ]);
      expect(converted.outcome).toBe(
        switched.outcome === 'updated' && switched.admitted === 1 ? 'event_full' : 'updated',
      );
      const manualCount = await admin
        .from('membership')
        .select('id', { count: 'exact', head: true })
        .eq('event_id', manual.id)
        .eq('role', 'guest')
        .eq('status', 'active');
      expect(manualCount.count).toBe(1);
    });

    it('permits archived actions and denies direct RPC and table access to anon and authenticated Admins', async () => {
      const { a, t, event, expected } = await fixture();
      const archived = await admin
        .from('event')
        .update({ archived_at: new Date().toISOString() })
        .eq('id', event.id);
      expect(archived.error).toBeNull();
      const params = attendeeMutationParams(event.id, a.id, t.id, expected);
      for (const client of [anon, await signedInClient(a)]) {
        for (const [name, args] of [
          [
            'list_attendees',
            {
              p_event_id: event.id,
              p_actor_id: a.id,
              p_search: '',
              p_role: null,
              p_after_name: null,
              p_after_user_id: null,
            },
          ],
          ['change_attendee_role', { ...params, p_role: 'guest', p_max_guests: 150 }],
          ['remove_attendee', params],
          ['block_attendee', params],
          ['mutate_attendee', { ...params, p_action: 'remove', p_role: null, p_max_guests: null }],
        ] as const) {
          const result = await client.rpc(name, args);
          expect(result.error).not.toBeNull();
          expect(result.data).toBeNull();
        }
        const hidden = await client
          .from('membership')
          .select('access_version')
          .eq('event_id', event.id);
        expect(hidden.error).toBeNull();
        expect(hidden.data).toEqual([]);
        const denied = await client
          .from('membership')
          .update({ role: 'guest' })
          .eq('id', expected.id);
        expect(denied.error).not.toBeNull();
      }
      await expect(call(event.id, a.id, t.id, 'role', expected, 'guest')).resolves.toMatchObject({
        outcome: 'updated',
      });
    });
  });

  describe('S-17 manual check-in and coverage (D-157)', () => {
    const attendees = createAttendeeStore(db);
    const invites = createInviteStore(db);
    const page = { search: '', role: null, subEventId: null, checkIn: null, after: null };

    async function member(eventId: string, userId: string) {
      const result = await admin
        .from('membership')
        .select('*')
        .eq('event_id', eventId)
        .eq('user_id', userId)
        .single();
      expect(result.error).toBeNull();
      return result.data as {
        id: string;
        access_version: number;
        role: string;
        status: string;
        admin_verified_at: string | null;
        requested_at: string;
      };
    }
    async function edit(eventId: string, userId: string, fields: Record<string, unknown>) {
      const result = await admin
        .from('membership')
        .update(fields)
        .eq('event_id', eventId)
        .eq('user_id', userId);
      expect(result.error).toBeNull();
    }
    const version = (row: Awaited<ReturnType<typeof member>>) => ({
      id: row.id,
      version: String(row.access_version),
    });
    async function fixture() {
      const a = await createNamedUser('Admin');
      const t = await createNamedUser('Guest');
      const x = await createNamedUser('Other');
      const event = await createdEvent(a.id);
      await addMember(event.id, t.id, 'guest', 'active');
      const schedule = await admin
        .from('sub_event')
        .select('id')
        .eq('event_id', event.id)
        .order('starts_at');
      expect(schedule.error).toBeNull();
      const subEvents = (schedule.data ?? []).map((row: { id: string }) => row.id);
      const before = await member(event.id, t.id);
      return { a, t, x, event, subEvents, before, expected: version(before) };
    }
    async function verificationRows(userId: string) {
      const result = await admin
        .from('venue_verification')
        .select('*')
        .eq('user_id', userId)
        .order('sub_event_id');
      expect(result.error).toBeNull();
      return result.data;
    }
    async function guestLink(eventId: string) {
      const result = await admin
        .from('invite')
        .select('token')
        .eq('event_id', eventId)
        .eq('role', 'guest')
        .single();
      expect(result.error).toBeNull();
      return result.data as { token: string };
    }

    it('refuses wrong-role, inactive, outsider and other-event actors without writing', async () => {
      const { a, t, x, event, before, expected } = await fixture();
      await createdEvent(x.id);
      for (const state of [null, 'pending', 'removed', 'blocked', 'guest', 'photographer']) {
        if (state === 'pending') await addMember(event.id, x.id, 'guest', 'pending');
        else if (state !== null)
          await edit(event.id, x.id, {
            role: state === 'photographer' ? 'photographer' : 'guest',
            status: ['guest', 'photographer'].includes(state) ? 'active' : state,
          });
        const outcome = state === 'guest' || state === 'photographer' ? 'wrong_role' : 'not_member';
        await expect(attendees.forceVerify(event.id, x.id, t.id, expected)).resolves.toEqual({
          outcome,
        });
        await expect(attendees.list(event.id, x.id, page)).resolves.toEqual({ outcome });
        await expect(member(event.id, t.id)).resolves.toEqual(before);
      }
      const deleted = await admin
        .from('event')
        .update({ deleted_at: iso(T0) })
        .eq('id', event.id);
      expect(deleted.error).toBeNull();
      for (const eventId of [event.id, randomUUID()]) {
        await expect(attendees.forceVerify(eventId, a.id, t.id, expected)).resolves.toEqual({
          outcome: 'not_found',
        });
        await expect(attendees.list(eventId, a.id, page)).resolves.toEqual({
          outcome: 'not_found',
        });
      }
      await expect(member(event.id, t.id)).resolves.toEqual(before);
    }, 120_000);

    it('refuses absent, Admin, inactive and stale targets without a grant', async () => {
      const { a, t, x, event, before, expected } = await fixture();
      const other = await createdEvent(x.id);
      await addMember(other.id, t.id, 'guest', 'active');
      await expect(attendees.forceVerify(event.id, a.id, x.id, expected)).resolves.toEqual({
        outcome: 'not_found',
      });
      await expect(attendees.forceVerify(event.id, a.id, a.id, expected)).resolves.toEqual({
        outcome: 'invalid_request',
      });
      for (const stale of [
        { ...expected, id: randomUUID() },
        { ...expected, version: '2' },
      ]) {
        await expect(attendees.forceVerify(event.id, a.id, t.id, stale)).resolves.toEqual({
          outcome: 'membership_changed',
        });
        await expect(member(event.id, t.id)).resolves.toEqual(before);
      }
      for (const status of ['pending', 'removed', 'blocked']) {
        await edit(event.id, t.id, { status });
        const current = await member(event.id, t.id);
        await expect(
          attendees.forceVerify(event.id, a.id, t.id, version(current)),
        ).resolves.toEqual({ outcome: 'membership_changed' });
        await expect(member(event.id, t.id)).resolves.toEqual(current);
      }
    }, 120_000);

    it('preserves the first timestamp, counter, membership fields and venue rows across concurrent repeats', async () => {
      const { a, t, event, subEvents, expected } = await fixture();
      await edit(event.id, t.id, { last_viewed_at: iso(T0) });
      expect(
        (
          await admin
            .from('venue_verification')
            .insert({ user_id: t.id, sub_event_id: subEvents[0]!, method: 'qr' })
        ).error,
      ).toBeNull();
      const before = await member(event.id, t.id);
      const venueBefore = await verificationRows(t.id);
      const [first, second] = await Promise.all([
        attendees.forceVerify(event.id, a.id, t.id, expected),
        attendees.forceVerify(event.id, a.id, t.id, expected),
      ]);
      expect(first.outcome).toBe('verified');
      expect(second).toEqual(first);
      if (first.outcome !== 'verified') throw new Error('Manual grant refused');
      expect(Number.isNaN(Date.parse(first.adminVerifiedAt))).toBe(false);
      const after = await member(event.id, t.id);
      expect(after).toEqual({ ...before, admin_verified_at: after.admin_verified_at });
      expect(after.admin_verified_at).not.toBeNull();
      await expect(attendees.forceVerify(event.id, a.id, t.id, expected)).resolves.toEqual(first);
      await expect(verificationRows(t.id)).resolves.toEqual(venueBefore);
      expect((await store.findForCaller(event.id, t.id))?.verification).toEqual({
        everySubEvent: true,
        subEventIds: [subEvents[0]!],
      });
      await edit(event.id, t.id, { role: 'photographer' });
      const photographer = await member(event.id, t.id);
      await expect(
        attendees.forceVerify(event.id, a.id, t.id, version(photographer)),
      ).resolves.toMatchObject({
        outcome: 'verified',
        adminVerifiedAt: first.adminVerifiedAt,
        membership: { role: 'photographer' },
      });
    });

    it('invalidates old actions after role changes, removal, blocking, rejoin and row recreation', async () => {
      const { a, t, event, subEvents, expected } = await fixture();
      expect(
        (
          await admin
            .from('venue_verification')
            .insert({ user_id: t.id, sub_event_id: subEvents[0]!, method: 'gps' })
        ).error,
      ).toBeNull();
      const venueBefore = await verificationRows(t.id);
      await expect(attendees.forceVerify(event.id, a.id, t.id, expected)).resolves.toMatchObject({
        outcome: 'verified',
      });
      for (const fields of [
        { role: 'photographer' },
        { role: 'guest' },
        { status: 'removed' },
        { status: 'blocked' },
      ]) {
        await edit(event.id, t.id, fields);
        await expect(attendees.forceVerify(event.id, a.id, t.id, expected)).resolves.toEqual({
          outcome: 'membership_changed',
        });
      }
      await edit(event.id, t.id, { status: 'removed' });
      const link = await guestLink(event.id);
      await expect(invites.join(t.id, link, 150)).resolves.toMatchObject({ outcome: 'rejoined' });
      const rejoined = await member(event.id, t.id);
      expect(rejoined.admin_verified_at).toBeNull();
      await expect(verificationRows(t.id)).resolves.toEqual(venueBefore);
      await expect(attendees.forceVerify(event.id, a.id, t.id, expected)).resolves.toEqual({
        outcome: 'membership_changed',
      });
      expect((await admin.from('membership').delete().eq('id', rejoined.id)).error).toBeNull();
      await addMember(event.id, t.id, 'guest', 'active');
      await expect(attendees.forceVerify(event.id, a.id, t.id, version(rejoined))).resolves.toEqual(
        { outcome: 'membership_changed' },
      );
    }, 120_000);

    it.each(['remove', 'block'] as const)(
      'serializes manual check-in against %s without granting an inactive target',
      async (action) => {
        const { a, t, event, before, expected } = await fixture();
        const [grant, change] = await Promise.all([
          attendees.forceVerify(event.id, a.id, t.id, expected),
          attendees.mutate(event.id, a.id, t.id, action, expected, null, 150),
        ]);
        expect(change.outcome).toBe('updated');
        expect(['verified', 'membership_changed']).toContain(grant.outcome);
        const after = await member(event.id, t.id);
        expect(after.status).toBe(action === 'remove' ? 'removed' : 'blocked');
        expect(after.access_version).toBe(before.access_version + 1);
        expect(after.admin_verified_at === null).toBe(grant.outcome !== 'verified');
        await expect(attendees.forceVerify(event.id, a.id, t.id, version(after))).resolves.toEqual({
          outcome: 'membership_changed',
        });
      },
    );

    it('refuses an old manual action during remove and rejoin while clearing only manual coverage', async () => {
      const { a, t, event, subEvents, expected } = await fixture();
      expect(
        (
          await admin
            .from('venue_verification')
            .insert({ user_id: t.id, sub_event_id: subEvents[0]!, method: 'qr' })
        ).error,
      ).toBeNull();
      await attendees.forceVerify(event.id, a.id, t.id, expected);
      await attendees.mutate(event.id, a.id, t.id, 'remove', expected, null, 150);
      const link = await guestLink(event.id);
      const [grant, join] = await Promise.all([
        attendees.forceVerify(event.id, a.id, t.id, expected),
        invites.join(t.id, link, 150),
      ]);
      expect(grant).toEqual({ outcome: 'membership_changed' });
      expect(join.outcome).toBe('rejoined');
      expect((await member(event.id, t.id)).admin_verified_at).toBeNull();
      expect((await store.findForCaller(event.id, t.id))?.verification).toEqual({
        everySubEvent: false,
        subEventIds: [subEvents[0]!],
      });
    });

    it('shares the upload lock and permits every sub-event after the grant without fabricating venue rows', async () => {
      const { a, t, event, subEvents, expected } = await fixture();
      const media = createMediaStore(db);
      const offer = (subEventId: string): NewUpload => {
        const mediaId = randomUUID();
        const keys = uploadKeys(mediaId);
        return {
          mediaId,
          eventId: event.id,
          subEventId,
          userId: t.id,
          role: 'guest',
          contentHash: randomBytes(32).toString('hex'),
          capturedAt: null,
          uploadKey: keys.photo,
          uploadThumbKey: keys.thumbnail,
          verifiedSubEventIds: [],
        };
      };
      const upload = offer(subEvents[0]!);
      await expect(media.start(upload, UPLOAD_LIMITS)).resolves.toEqual({
        outcome: 'unverified',
      });
      const [grant, concurrent] = await Promise.all([
        attendees.forceVerify(event.id, a.id, t.id, expected),
        media.start(upload, UPLOAD_LIMITS),
      ]);
      expect(grant.outcome).toBe('verified');
      expect(['created', 'unverified']).toContain(concurrent.outcome);
      const retry = await media.start(upload, UPLOAD_LIMITS);
      expect(retry.outcome).toBe(concurrent.outcome === 'created' ? 'resumed' : 'created');
      for (const subEventId of subEvents.slice(1)) {
        await expect(media.start(offer(subEventId), UPLOAD_LIMITS)).resolves.toMatchObject({
          outcome: 'created',
        });
      }
      await expect(verificationRows(t.id)).resolves.toEqual([]);
    });

    it('filters one selected sub-event with manual coverage, role exemptions and event-scoped GPS or QR rows', async () => {
      const { a, t, x, event, subEvents, expected } = await fixture();
      const p = await createNamedUser('Photographer');
      const u = await createNamedUser('Unverified');
      await addMember(event.id, x.id, 'guest', 'active');
      await addMember(event.id, p.id, 'photographer', 'active');
      await addMember(event.id, u.id, 'guest', 'active');
      const other = await createdEvent(a.id);
      const foreign = await admin
        .from('sub_event')
        .select('id')
        .eq('event_id', other.id)
        .limit(1)
        .single();
      expect(foreign.error).toBeNull();
      const foreignId = (foreign.data as { id: string }).id;
      expect(
        (
          await admin.from('venue_verification').insert([
            { user_id: x.id, sub_event_id: subEvents[0]!, method: 'gps' },
            { user_id: x.id, sub_event_id: foreignId, method: 'qr' },
          ])
        ).error,
      ).toBeNull();
      await attendees.forceVerify(event.id, a.id, t.id, expected);
      const ids = async (subEventId: string, checkIn: 'checked_in' | 'not_checked_in') => {
        const result = await attendees.list(event.id, a.id, { ...page, subEventId, checkIn });
        if (result.outcome !== 'listed') throw new Error('List refused');
        return result.rows.map((row) => row.userId).sort();
      };
      await expect(ids(subEvents[0]!, 'checked_in')).resolves.toEqual(
        [a.id, t.id, x.id, p.id].sort(),
      );
      await expect(ids(subEvents[0]!, 'not_checked_in')).resolves.toEqual([u.id]);
      await expect(ids(subEvents[1]!, 'checked_in')).resolves.toEqual([a.id, t.id, p.id].sort());
      await expect(ids(subEvents[1]!, 'not_checked_in')).resolves.toEqual([u.id, x.id].sort());
      expect(
        (
          await admin
            .from('venue_verification')
            .insert({ user_id: x.id, sub_event_id: subEvents[1]!, method: 'qr' })
        ).error,
      ).toBeNull();
      await expect(ids(subEvents[1]!, 'checked_in')).resolves.toEqual(
        [a.id, t.id, x.id, p.id].sort(),
      );
      const listed = await attendees.list(event.id, a.id, {
        ...page,
        search: 'oThEr',
        role: 'guest',
        subEventId: subEvents[0]!,
        checkIn: 'checked_in',
      });
      expect(listed).toMatchObject({
        outcome: 'listed',
        rows: [
          {
            userId: x.id,
            verification: { everySubEvent: false, subEventIds: subEvents.slice(0, 2).sort() },
          },
        ],
      });
      for (const status of ['pending', 'removed', 'blocked']) {
        await edit(event.id, x.id, { status });
        const result = await attendees.list(event.id, a.id, page);
        if (result.outcome !== 'listed') throw new Error('List refused');
        expect(result.rows.some((row) => row.userId === x.id)).toBe(false);
      }
      const result = await attendees.list(event.id, a.id, page);
      if (result.outcome !== 'listed') throw new Error('List refused');
      expect(Object.keys(result.rows[0]!).sort()).toEqual([
        'avatarKey',
        'dnpActive',
        'fullName',
        'id',
        'requestedAt',
        'role',
        'userId',
        'verification',
        'version',
      ]);
    }, 120_000);

    it('refuses foreign, unknown and deleted filter targets and invalid direct filter arguments', async () => {
      const { a, event, subEvents } = await fixture();
      const other = await createdEvent(a.id);
      const foreign = await admin
        .from('sub_event')
        .select('id')
        .eq('event_id', other.id)
        .limit(1)
        .single();
      expect(foreign.error).toBeNull();
      expect((await admin.from('sub_event').delete().eq('id', subEvents[0]!)).error).toBeNull();
      for (const subEventId of [subEvents[0]!, (foreign.data as { id: string }).id, randomUUID()]) {
        await expect(attendees.list(event.id, a.id, { ...page, subEventId })).resolves.toEqual({
          outcome: 'not_found',
        });
      }
      await expect(
        attendees.list(event.id, a.id, { ...page, checkIn: 'checked_in' }),
      ).resolves.toEqual({ outcome: 'invalid_request' });
      const direct = await admin.rpc('list_attendees', {
        p_event_id: event.id,
        p_actor_id: a.id,
        p_search: '',
        p_role: null,
        p_after_name: null,
        p_after_user_id: null,
        p_sub_event_id: subEvents[1]!,
        p_check_in: 'unknown',
      });
      expect(direct.error).toBeNull();
      expect(direct.data).toEqual({ outcome: 'invalid_request' });
    });

    it('keeps literal search and name/user pagination bounded at 0, 1, 50 and 51 rows', async () => {
      const { a, t, event } = await fixture();
      const filtered = { ...page, role: 'photographer' as const };
      await expect(attendees.list(event.id, a.id, filtered)).resolves.toMatchObject({ rows: [] });
      await edit(event.id, t.id, { role: 'photographer' });
      await expect(attendees.list(event.id, a.id, filtered)).resolves.toMatchObject({
        rows: [{ userId: t.id }],
      });
      expect(
        (await admin.from('profile').update({ full_name: 'Duplicate Name' }).eq('user_id', t.id))
          .error,
      ).toBeNull();
      const people = await Promise.all(
        Array.from({ length: 51 }, () => createNamedUser('Duplicate Name')),
      );
      expect(
        (
          await admin.from('membership').insert(
            people.slice(0, 49).map((person) => ({
              event_id: event.id,
              user_id: person.id,
              role: 'photographer',
              status: 'active',
            })),
          )
        ).error,
      ).toBeNull();
      const fifty = await attendees.list(event.id, a.id, filtered);
      if (fifty.outcome !== 'listed') throw new Error('List refused');
      expect(fifty.rows).toHaveLength(50);
      await addMember(event.id, people[49]!.id, 'photographer', 'active');
      const fiftyOne = await attendees.list(event.id, a.id, filtered);
      if (fiftyOne.outcome !== 'listed') throw new Error('List refused');
      expect(fiftyOne.rows).toHaveLength(51);
      await addMember(event.id, people[50]!.id, 'photographer', 'active');
      const first = await attendees.list(event.id, a.id, filtered);
      if (first.outcome !== 'listed') throw new Error('List refused');
      expect(first.rows).toHaveLength(51);
      const last = first.rows[49]!;
      const second = await attendees.list(event.id, a.id, {
        ...filtered,
        after: { name: last.fullName, userId: last.userId },
      });
      if (second.outcome !== 'listed') throw new Error('List refused');
      expect(second.rows).toHaveLength(2);
      expect([...first.rows.slice(0, 50), ...second.rows].map((row) => row.userId)).toEqual(
        [t.id, ...people.map((person) => person.id)].sort(),
      );
    }, 120_000);

    it('permits archived grants but denies anon and authenticated RPC execution and table access', async () => {
      const { a, t, event, subEvents, expected } = await fixture();
      expect(
        (
          await admin
            .from('event')
            .update({ archived_at: iso(T0) })
            .eq('id', event.id)
        ).error,
      ).toBeNull();
      const params = attendeeMutationParams(event.id, a.id, t.id, expected);
      for (const client of [anon, await signedInClient(a)]) {
        const base = {
          p_event_id: event.id,
          p_actor_id: a.id,
          p_search: '',
          p_role: null,
          p_after_name: null,
          p_after_user_id: null,
        };
        for (const [name, args] of [
          ['force_verify_attendee', params],
          ['list_attendees', base],
          ['list_attendees', { ...base, p_sub_event_id: subEvents[0]!, p_check_in: 'checked_in' }],
        ] as const) {
          const result = await client.rpc(name, args);
          expect(result.data).toBeNull();
          expect(result.error?.code).toBe('42501');
        }
        for (const table of ['membership', 'venue_verification']) {
          const result = await client.from(table).select('*');
          expect(result.error).toBeNull();
          expect(result.data).toEqual([]);
        }
      }
      expect((await member(event.id, t.id)).admin_verified_at).toBeNull();
      await expect(attendees.forceVerify(event.id, a.id, t.id, expected)).resolves.toMatchObject({
        outcome: 'verified',
      });
      await expect(
        attendees.list(event.id, a.id, {
          ...page,
          subEventId: subEvents[0]!,
          checkIn: 'checked_in',
        }),
      ).resolves.toMatchObject({ outcome: 'listed' });
    });
  });

  describe('pending approvals (D-144)', () => {
    const joinRequests = createJoinRequestStore(db);
    const invites = createInviteStore(db);
    // A small cap, as the join_event tests pass, so the last place costs a few accounts.
    const CAP = 3;

    interface Row {
      id: string;
      user_id: string;
      role: string;
      status: string;
      access_version: number;
      requested_at: string;
      admin_verified_at: string | null;
      last_viewed_at: string | null;
    }
    async function row(eventId: string, userId: string): Promise<Row | null> {
      const result = await admin
        .from('membership')
        .select(
          'id, user_id, role, status, access_version, requested_at, admin_verified_at, last_viewed_at',
        )
        .eq('event_id', eventId)
        .eq('user_id', userId)
        .maybeSingle();
      expect(result.error).toBeNull();
      return result.data;
    }
    // Every membership of the event, so a refusal can be checked to have written nothing.
    async function snapshot(eventId: string) {
      const result = await admin
        .from('membership')
        .select('id, user_id, role, status, access_version, requested_at')
        .eq('event_id', eventId)
        .order('user_id');
      expect(result.error).toBeNull();
      return result.data;
    }
    async function addRequest(
      eventId: string,
      userId: string,
      role: string,
      requestedAt = new Date().toISOString(),
      status = 'pending',
    ) {
      const result = await admin
        .from('membership')
        .insert({ event_id: eventId, user_id: userId, role, status, requested_at: requestedAt });
      expect(result.error).toBeNull();
    }
    // The person with the row id and counter the list would have handed the app.
    async function target(eventId: string, userId: string) {
      const current = await row(eventId, userId);
      if (current === null) throw new Error('No membership to target');
      return { userId, expected: { id: current.id, version: String(current.access_version) } };
    }
    async function token(eventId: string, role: 'guest' | 'photographer') {
      const link = await admin
        .from('invite')
        .select('token')
        .eq('event_id', eventId)
        .eq('role', role)
        .is('revoked_at', null)
        .single();
      expect(link.error).toBeNull();
      return (link.data as { token: string }).token;
    }
    async function activeGuests(eventId: string) {
      const count = await admin
        .from('membership')
        .select('id', { count: 'exact', head: true })
        .eq('event_id', eventId)
        .eq('role', 'guest')
        .eq('status', 'active');
      expect(count.error).toBeNull();
      return count.count;
    }
    const approve = (eventId: string, actorId: string, targets: RequestTarget[], cap = CAP) =>
      joinRequests.act(eventId, actorId, 'approve', targets, cap);
    const reject = (eventId: string, actorId: string, targets: RequestTarget[]) =>
      joinRequests.act(eventId, actorId, 'reject', targets, CAP);
    const block = (eventId: string, actorId: string, one: RequestTarget) =>
      joinRequests.act(eventId, actorId, 'block', [one], CAP);

    it('lists pending requests oldest first to the microsecond, with no avatar or private column', async () => {
      const [a, g1, g2, p, x, r] = [
        await createNamedUser('Admin'),
        await createNamedUser('Guest One'),
        await createNamedUser('Guest Two'),
        await createNamedUser('Photographer'),
        await createNamedUser('Active Guest'),
        await createNamedUser('Removed Guest'),
      ];
      const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      // Two requests in one microsecond, and one a microsecond later.
      await addRequest(event.id, g1.id, 'guest', '2026-10-04T10:00:00.000001Z');
      await addRequest(event.id, g2.id, 'guest', '2026-10-04T10:00:00.000001Z');
      await addRequest(event.id, p.id, 'photographer', '2026-10-04T10:00:00.000002Z');
      await addMember(event.id, x.id, 'guest', 'active');
      await addMember(event.id, r.id, 'guest', 'removed');
      // A Do Not Publish subject with an avatar: list_pending_requests returns dnpActive: true so
      // presignAvatar hides it from the Admin (D-143, D-144, D-183).
      const g1AvatarKey = `users/${g1.id}/avatar_${randomUUID()}.jpg`;
      const avatar = await admin
        .from('profile')
        .update({ avatar_key: g1AvatarKey })
        .eq('user_id', g1.id);
      expect(avatar.error).toBeNull();
      const dnp = await admin
        .from('membership')
        .update({ dnp_activated_at: iso(T0) })
        .eq('event_id', event.id)
        .eq('user_id', g1.id);
      expect(dnp.error).toBeNull();

      const listed = await joinRequests.list(event.id, a.id, null);
      if (listed.outcome !== 'listed') throw new Error(`expected listed, got ${listed.outcome}`);
      const tied = [g1.id, g2.id].sort();
      expect(listed.rows.map((one) => one.userId)).toEqual([...tied, p.id]);
      expect(listed.rows.find((one) => one.userId === g1.id)).toMatchObject({
        avatarKey: g1AvatarKey,
        dnpActive: true,
      });
      expect(listed.rows.map((one) => one.requestedAt)).toEqual([
        '2026-10-04T10:00:00.000001Z',
        '2026-10-04T10:00:00.000001Z',
        '2026-10-04T10:00:00.000002Z',
      ]);
      expect(listed.activeGuests).toBe(1);
      expect(listed.rows[2]).toMatchObject({
        role: 'photographer',
        fullName: 'Photographer',
        version: '1',
      });
      expect(Object.keys(listed.rows[0]!).sort()).toEqual([
        'avatarKey',
        'dnpActive',
        'fullName',
        'id',
        'requestedAt',
        'role',
        'userId',
        'version',
      ]);
      await expect(
        joinRequests.list(event.id, a.id, {
          requestedAt: listed.rows[0]!.requestedAt,
          userId: tied[0]!,
        }),
      ).resolves.toMatchObject({ rows: [{ userId: tied[1] }, { userId: p.id }] });

      // A pending Guest who opens the Photographer link keeps their request as it was.
      await expect(
        invites.join(g1.id, { token: await token(event.id, 'photographer') }, CAP),
      ).resolves.toMatchObject({
        outcome: 'member',
        membership: { role: 'guest', status: 'pending' },
      });

      const archived = await admin
        .from('event')
        .update({ archived_at: new Date().toISOString() })
        .eq('id', event.id);
      expect(archived.error).toBeNull();
      await expect(joinRequests.list(event.id, a.id, null)).resolves.toMatchObject({
        outcome: 'listed',
      });
    });

    it('rechecks the event and the actor in every function and writes nothing', async () => {
      const [a, t, x] = [
        await createNamedUser('Admin'),
        await createNamedUser('Requester'),
        await createNamedUser('Actor'),
      ];
      const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      const other = await createdEvent(x.id);
      await addRequest(event.id, t.id, 'guest');
      const one = await target(event.id, t.id);
      const everything = (eventId: string, actorId: string) =>
        Promise.all([
          joinRequests.list(eventId, actorId, null),
          approve(eventId, actorId, [one]),
          reject(eventId, actorId, [one]),
          block(eventId, actorId, one),
        ]);
      // x is the Admin of `other`, and holds each state in this event in turn.
      for (const state of [null, 'pending', 'removed', 'blocked', 'guest', 'photographer']) {
        if (state === 'pending') await addRequest(event.id, x.id, 'guest');
        else if (state !== null) {
          const edited = await admin
            .from('membership')
            .update({
              role: state === 'photographer' ? 'photographer' : 'guest',
              status: ['guest', 'photographer'].includes(state) ? 'active' : state,
            })
            .eq('event_id', event.id)
            .eq('user_id', x.id);
          expect(edited.error).toBeNull();
        }
        const outcome = state === 'guest' || state === 'photographer' ? 'wrong_role' : 'not_member';
        for (const result of await everything(event.id, x.id)) expect(result).toEqual({ outcome });
      }
      for (const result of await everything(other.id, a.id))
        expect(result).toEqual({ outcome: 'not_member' });
      for (const result of await everything(randomUUID(), a.id))
        expect(result).toEqual({ outcome: 'not_found' });
      await expect(row(event.id, t.id)).resolves.toMatchObject({
        status: 'pending',
        access_version: 1,
      });
      await expect(row(event.id, a.id)).resolves.toMatchObject({
        role: 'admin',
        status: 'active',
        access_version: 1,
      });

      const deleted = await admin
        .from('event')
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', event.id);
      expect(deleted.error).toBeNull();
      for (const result of await everything(event.id, a.id))
        expect(result).toEqual({ outcome: 'not_found' });
      await expect(row(event.id, t.id)).resolves.toMatchObject({
        status: 'pending',
        access_version: 1,
      });
    }, 120_000);

    it('refuses a whole batch for one target that is not a live request, and writes nothing', async () => {
      const [a, t, gone, elsewhere, active, stale, remade] = [
        await createNamedUser('Admin'),
        await createNamedUser('Requester'),
        await createNamedUser('No Row'),
        await createNamedUser('Elsewhere'),
        await createNamedUser('Active'),
        await createNamedUser('Stale'),
        await createNamedUser('Remade'),
      ];
      const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      const other = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      await addRequest(event.id, t.id, 'guest');
      await addRequest(other.id, elsewhere.id, 'guest');
      await addMember(event.id, active.id, 'guest', 'active');
      await addRequest(event.id, stale.id, 'guest');
      await addRequest(event.id, remade.id, 'photographer');
      const good = await target(event.id, t.id);
      const staleToken = await target(event.id, stale.id);
      // A rejoin or a role change advances the counter, so the loaded token is stale.
      const bumped = await admin
        .from('membership')
        .update({ requested_at: new Date().toISOString() })
        .eq('event_id', event.id)
        .eq('user_id', stale.id);
      expect(bumped.error).toBeNull();
      // A request cancelled and made again through the link keeps the row as removed and
      // advances access_version, so the loaded token is stale (D-143, D-183).
      const remadeToken = await target(event.id, remade.id);
      const cancelled = await invites.cancelJoinRequest(event.id, remade.id);
      expect(cancelled).toEqual({ role: 'photographer', status: 'removed' });
      await expect(
        invites.join(remade.id, { token: await token(event.id, 'guest') }, CAP),
      ).resolves.toMatchObject({
        outcome: 'rejoined',
        membership: { role: 'guest', status: 'pending' },
      });
      await expect(row(event.id, remade.id)).resolves.toMatchObject({ access_version: 3 });

      const elsewhereRow = await row(other.id, elsewhere.id);
      const adminRow = await row(event.id, a.id);
      const bad = [
        { userId: gone.id, expected: { id: randomUUID(), version: '1' } },
        { userId: elsewhere.id, expected: { id: elsewhereRow!.id, version: '1' } },
        {
          userId: a.id,
          expected: { id: adminRow!.id, version: String(adminRow!.access_version) },
        },
        await target(event.id, active.id),
        staleToken,
        remadeToken,
      ];
      const before = await snapshot(event.id);
      const otherBefore = await snapshot(other.id);
      for (const wrong of bad) {
        await expect(approve(event.id, a.id, [good, wrong], 150)).resolves.toEqual({
          outcome: 'membership_changed',
        });
        await expect(reject(event.id, a.id, [wrong, good])).resolves.toEqual({
          outcome: 'membership_changed',
        });
        await expect(block(event.id, a.id, wrong)).resolves.toEqual({
          outcome: 'membership_changed',
        });
      }
      await expect(snapshot(event.id)).resolves.toEqual(before);
      await expect(snapshot(other.id)).resolves.toEqual(otherBefore);
      // The same good target alone still goes through.
      await expect(approve(event.id, a.id, [good], 150)).resolves.toMatchObject({
        outcome: 'updated',
        memberships: [{ userId: t.id, status: 'active' }],
      });
    }, 120_000);

    it('admits Guests only within the cap and never part of a batch, and Photographers at it', async () => {
      const [a, x, y, g1, g2, p] = [
        await createNamedUser('Admin'),
        await createNamedUser('Active One'),
        await createNamedUser('Active Two'),
        await createNamedUser('Guest One'),
        await createNamedUser('Guest Two'),
        await createNamedUser('Photographer'),
      ];
      const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      // CAP - 1 active Guests, then two pending Guests: the 1,499-plus-2 case at a cap of 3.
      await addMember(event.id, x.id, 'guest', 'active');
      await addMember(event.id, y.id, 'guest', 'active');
      await addRequest(event.id, g1.id, 'guest');
      await addRequest(event.id, g2.id, 'guest');
      await addRequest(event.id, p.id, 'photographer');
      const [t1, t2, tp] = [
        await target(event.id, g1.id),
        await target(event.id, g2.id),
        await target(event.id, p.id),
      ];
      const before = await snapshot(event.id);
      await expect(approve(event.id, a.id, [t1, t2, tp])).resolves.toEqual({
        outcome: 'event_full',
      });
      await expect(snapshot(event.id)).resolves.toEqual(before);

      const one = await approve(event.id, a.id, [t1]);
      expect(one).toEqual({
        outcome: 'updated',
        memberships: [
          {
            userId: g1.id,
            role: 'guest',
            status: 'active',
            accessVersion: accessVersion(t1.expected.id, '2'),
          },
        ],
      });
      await expect(activeGuests(event.id)).resolves.toBe(CAP);
      await expect(approve(event.id, a.id, [t2])).resolves.toEqual({ outcome: 'event_full' });
      await expect(approve(event.id, a.id, [tp])).resolves.toMatchObject({
        outcome: 'updated',
        memberships: [{ userId: p.id, role: 'photographer', status: 'active' }],
      });
      await expect(row(event.id, g2.id)).resolves.toMatchObject({
        status: 'pending',
        access_version: 1,
      });
      await expect(activeGuests(event.id)).resolves.toBe(CAP);
    }, 120_000);

    it('rejects into a removed row that may ask again, and blocks so join_event answers blocked', async () => {
      const [a, r, b] = [
        await createNamedUser('Admin'),
        await createNamedUser('Rejected'),
        await createNamedUser('Blocked'),
      ];
      const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      await addRequest(event.id, r.id, 'photographer');
      await addRequest(event.id, b.id, 'guest');
      const viewed = await admin
        .from('membership')
        .update({ last_viewed_at: iso(T0) })
        .eq('event_id', event.id)
        .in('user_id', [r.id, b.id]);
      expect(viewed.error).toBeNull();
      const [beforeR, beforeB] = [await row(event.id, r.id), await row(event.id, b.id)];

      await expect(reject(event.id, a.id, [await target(event.id, r.id)])).resolves.toMatchObject({
        outcome: 'updated',
        memberships: [{ userId: r.id, role: 'photographer', status: 'removed' }],
      });
      await expect(row(event.id, r.id)).resolves.toEqual({
        ...beforeR,
        status: 'removed',
        access_version: 2,
      });
      await expect(
        invites.join(r.id, { token: await token(event.id, 'guest') }, CAP),
      ).resolves.toMatchObject({
        outcome: 'rejoined',
        membership: { role: 'guest', status: 'pending' },
      });
      await expect(row(event.id, r.id)).resolves.toMatchObject({
        id: beforeR!.id,
        access_version: 3,
      });

      await expect(block(event.id, a.id, await target(event.id, b.id))).resolves.toMatchObject({
        outcome: 'updated',
        memberships: [{ userId: b.id, status: 'blocked' }],
      });
      await expect(row(event.id, b.id)).resolves.toEqual({
        ...beforeB,
        status: 'blocked',
        access_version: 2,
      });
      for (const role of ['guest', 'photographer'] as const)
        await expect(
          invites.join(b.id, { token: await token(event.id, role) }, CAP),
        ).resolves.toEqual({ outcome: 'blocked' });
    }, 120_000);

    it('lets one of two racing approvals, joins, cancels or switches win, never both', async () => {
      const [a, x, p, j] = [
        await createNamedUser('Admin'),
        await createNamedUser('Active'),
        await createNamedUser('Pending'),
        await createNamedUser('Joiner'),
      ];

      // Approve against a join for the last place, on an auto event the cap left a request on
      // (D-142).
      const auto = await createdEvent(a.id);
      await addMember(auto.id, x.id, 'guest', 'active');
      await addRequest(auto.id, p.id, 'guest');
      const [approved, joined] = await Promise.all([
        approve(auto.id, a.id, [await target(auto.id, p.id)], 2),
        invites.join(j.id, { token: await token(auto.id, 'guest') }, 2),
      ]);
      expect([approved.outcome, joined.outcome].sort()).toEqual(
        approved.outcome === 'updated' ? ['full', 'updated'] : ['created', 'event_full'],
      );
      await expect(activeGuests(auto.id)).resolves.toBe(2);

      // Two approvals of one request.
      const twice = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      await addRequest(twice.id, p.id, 'guest');
      const same = await target(twice.id, p.id);
      const both = await Promise.all([
        approve(twice.id, a.id, [same]),
        approve(twice.id, a.id, [same]),
      ]);
      expect(both.map((one) => one.outcome).sort()).toEqual(['membership_changed', 'updated']);
      await expect(row(twice.id, p.id)).resolves.toMatchObject({
        status: 'active',
        access_version: 2,
      });

      // Approve against Cancel Request.
      const cancel = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      await addRequest(cancel.id, p.id, 'guest');
      const [kept, left] = await Promise.all([
        approve(cancel.id, a.id, [await target(cancel.id, p.id)]),
        invites.cancelJoinRequest(cancel.id, p.id),
      ]);
      if (kept.outcome === 'updated') {
        expect(left).toEqual({ role: 'guest', status: 'active' });
        await expect(row(cancel.id, p.id)).resolves.toMatchObject({ status: 'active' });
      } else {
        expect(kept).toEqual({ outcome: 'membership_changed' });
        expect(left).toEqual({ role: 'guest', status: 'removed' });
        await expect(row(cancel.id, p.id)).resolves.toMatchObject({
          status: 'removed',
          access_version: 2,
        });
      }

      // Approve against a switch to auto, which admits the oldest pending Guest first.
      const manual = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      await addMember(manual.id, x.id, 'guest', 'active');
      await addRequest(manual.id, j.id, 'guest', iso(T0));
      await addRequest(manual.id, p.id, 'guest', iso(T0 + HOUR));
      const [byHand, switched] = await Promise.all([
        approve(manual.id, a.id, [await target(manual.id, p.id)], 2),
        store.updateSettings(manual.id, { approvalMode: 'auto' }, 2),
      ]);
      expect(switched).toMatchObject({
        outcome: 'updated',
        admitted: byHand.outcome === 'updated' ? 0 : 1,
      });
      expect(byHand.outcome).toBe(
        switched.outcome === 'updated' && switched.admitted === 1 ? 'event_full' : 'updated',
      );
      await expect(activeGuests(manual.id)).resolves.toBe(2);
    }, 120_000);

    it('lets neither the publishable key nor a signed-in Admin call any of the functions', async () => {
      const [a, t] = [await createNamedUser('Admin'), await createNamedUser('Requester')];
      const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      await addRequest(event.id, t.id, 'guest');
      const one = await target(event.id, t.id);
      const targets = requestTargetsParam([one]);
      const actor = { p_event_id: event.id, p_actor_id: a.id };
      for (const client of [
        anon,
        // The event's own Admin, who still reads and writes nothing directly (root invariant 14).
        await signedInClient(a),
      ]) {
        for (const [name, args] of [
          [
            'list_pending_requests',
            { ...actor, p_after_requested_at: null, p_after_user_id: null },
          ],
          ['approve_requests', { ...actor, p_targets: targets, p_max_guests: 150 }],
          ['reject_requests', { ...actor, p_targets: targets }],
          [
            'block_request',
            {
              ...actor,
              p_user_id: t.id,
              p_expected_id: one.expected.id,
              p_expected_version: one.expected.version,
            },
          ],
          [
            'act_on_join_requests',
            { ...actor, p_targets: targets, p_action: 'approve', p_max_guests: 150 },
          ],
        ] as const) {
          const result = await client.rpc(name, args);
          expect(result.error).not.toBeNull();
          expect(result.data).toBeNull();
        }
      }
      await expect(row(event.id, t.id)).resolves.toMatchObject({
        status: 'pending',
        access_version: 1,
      });
    });
  });
}
