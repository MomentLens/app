// RLS and database tests for health_check, profile, subject, and Auth token verification.
import { randomUUID } from 'node:crypto';

import { describe, expect } from '@jest/globals';
import postgres from 'postgres';

import { FullName } from '@momentlens/shared-types';

import type { Sql } from '../../../src/db/sql';
import { createKeyFetcher, createServerClient } from '../../../src/db/supabase';
import { createTokenVerifier } from '../../../src/middleware/auth';
import { createDatabaseCheck } from '../../../src/services/health';
import { createFindProfile } from '../../../src/services/profiles';
import type { SqlClient } from '../../support/sql-client';
import { it } from './harness';
import type { RlsHarness } from './harness';

export function registerCoreRlsTests(ctx: RlsHarness): void {
  const {
    project,
    silent,
    db,
    owner,
    admin,
    anon,
    newEmail,
    createUser,
    createNamedUser,
    signedInClient,
  } = ctx;

  describe('health_check in the dev project', () => {
    it("shows the seeded row to the API's login", async () => {
      const result = await admin.from('health_check').select('id');
      expect(result.error).toBeNull();
      expect(result.data).toEqual([{ id: 1 }]);
    });

    it('shows no rows, and no error, to anon', async () => {
      const result = await anon.from('health_check').select('id');
      expect(result.error).toBeNull();
      expect(result.data).toEqual([]);
    });

    it("reports ok through the real database check with the API's login", async () => {
      await expect(createDatabaseCheck(db, silent)()).resolves.toBe('ok');
    });

    // The check's own guard against a login that RLS hides the row from: it answers error, not ok.
    it('reports error, not ok, when the check runs as anon', async () => {
      const asAnon = postgres(project.ownerDatabaseUrl, { max: 1, connection: { role: 'anon' } });
      try {
        await expect(createDatabaseCheck(asAnon as unknown as Sql, silent)()).resolves.toBe(
          'error',
        );
      } finally {
        await asAnon.end();
      }
    });
  });

  describe('profile and subject in the dev project', () => {
    async function readProfile(userId: string) {
      const result = await admin
        .from('profile')
        .select('user_id, full_name, avatar_key, notify_approval, notify_album')
        .eq('user_id', userId)
        .maybeSingle();
      expect(result.error).toBeNull();
      return result.data;
    }

    async function countSubjects(userId: string): Promise<number> {
      const result = await admin
        .from('subject')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId);
      expect(result.error).toBeNull();
      return result.count ?? -1;
    }

    it('creates the profile from the signup name, trimmed, with both notifications on', async () => {
      // U+3000 and U+00A0 are whitespace to String.prototype.trim, which FullName uses.
      const user = await createNamedUser('\u3000 Ayesha Khan\u00a0\t');
      await expect(readProfile(user.id)).resolves.toEqual({
        user_id: user.id,
        full_name: 'Ayesha Khan',
        avatar_key: null,
        notify_approval: true,
        notify_album: true,
      });
    });

    it('counts code points, so a name of 80 emoji is accepted', async () => {
      const name = '\u{1F600}'.repeat(80);
      const user = await createNamedUser(name);
      expect((await readProfile(user.id))?.full_name).toBe(name);
    });

    it.each(['عائشہ خان', '👨‍👩‍👧', 'Zoë O’Neil-Ünal', '\u200bAli'])(
      'accepts the name %s, as FullName does',
      async (name) => {
        expect(FullName.parse(name)).toBe(name);
        const user = await createNamedUser(name);
        expect((await readProfile(user.id))?.full_name).toBe(name);
      },
    );

    it.each([
      ['no name', {}],
      ['a blank name', { full_name: ' \u3000\t\u00a0' }],
      ['an 81-character name', { full_name: 'a'.repeat(81) }],
      ['a name that is not a string', { full_name: 42 }],
      // FullName refuses these too. The app calls Auth itself, so the trigger is the only check.
      ['a line break in the name', { full_name: 'Ayesha\nKhan' }],
      ['an escape character in the name', { full_name: 'Ayesha\u001b[31m' }],
      ['a zero-width space for a name', { full_name: '\u200b' }],
      ['a Hangul filler for a name', { full_name: '\u3164\u3164' }],
      ['tag characters for a name', { full_name: '\u{E0041}\u{E0042}' }],
    ])(
      'refuses signup with %s, so no account exists without a profile',
      async (_case, metadata) => {
        const email = newEmail();
        const refused = await createUser(metadata, email);
        expect(refused.error).not.toBeNull();
        expect(refused.data.user).toBeNull();

        // The same address signs up with a valid name, which it could not if the refused attempt
        // had left an account behind.
        const retried = await createUser({ full_name: 'Valid Name' }, email);
        expect(retried.error).toBeNull();
      },
    );

    // The trigger covers every account made since S-01's migration, and the backfill every live one
    // from before it (supabase/migrations/20260928202314_backfill_profiles.sql). GET /profiles/me
    // answers an account with no profile 401, so one that slips through looks like a broken
    // session. Other test runs may create or delete accounts meanwhile, so an account missing a
    // profile is read again before it counts.
    it('gives every live account a profile, the ones older than the trigger included', async () => {
      const live: string[] = [];
      for (let page = 1; ; page += 1) {
        const result = await admin.auth.admin.listUsers({ page, perPage: 1000 });
        expect(result.error).toBeNull();
        const users = result.data.users;
        live.push(
          ...users.filter((user) => !user.is_anonymous && !user.deleted_at).map((user) => user.id),
        );
        if (users.length < 1000) break;
      }

      const withProfile = new Set<string>();
      for (let start = 0; start < live.length; start += 100) {
        const result = await admin
          .from('profile')
          .select('user_id')
          .in('user_id', live.slice(start, start + 100));
        expect(result.error).toBeNull();
        for (const id of (result.data ?? []).map((row: { user_id: string }) => row.user_id)) {
          withProfile.add(id);
        }
      }

      const missing: string[] = [];
      for (const id of live.filter((userId) => !withProfile.has(userId))) {
        const user = await admin.auth.admin.getUserById(id);
        if (user.data.user && !user.data.user.deleted_at && (await readProfile(id)) === null) {
          missing.push(id);
        }
      }
      expect(missing).toEqual([]);
    });

    it('keeps one subject per user, and any number with no user', async () => {
      const user = await createNamedUser();
      expect((await admin.from('subject').insert({ user_id: user.id })).error).toBeNull();
      const second = await admin.from('subject').insert({ user_id: user.id });
      expect(second.error?.code).toBe('23505');

      const proxies = await admin
        .from('subject')
        .insert([{ user_id: null }, { user_id: null }])
        .select('id');
      expect(proxies.error).toBeNull();
      const proxyIds = (proxies.data ?? []).map((row: { id: string }) => row.id);
      expect(proxyIds).toHaveLength(2);
      expect((await admin.from('subject').delete().in('id', proxyIds)).error).toBeNull();
    });

    it('deletes the profile and the subject with the account (ON DELETE CASCADE)', async () => {
      const user = await createNamedUser();
      expect((await admin.from('subject').insert({ user_id: user.id })).error).toBeNull();
      expect((await admin.auth.admin.deleteUser(user.id)).error).toBeNull();
      await expect(readProfile(user.id)).resolves.toBeNull();
      await expect(countSubjects(user.id)).resolves.toBe(0);
    });

    // Every write is checked by its effect, read back with the secret key, so the test does not
    // depend on whether the refusal arrives as an error or as zero rows.
    async function expectNoAccess(client: SqlClient, ownId: string) {
      const other = await createNamedUser('Other Person');
      await admin.from('subject').insert({ user_id: other.id });

      for (const table of ['profile', 'subject'] as const) {
        const read = await client.from(table).select('*');
        expect(read.error).toBeNull();
        expect(read.data).toEqual([]);
      }

      for (const target of [ownId, other.id]) {
        await client.from('profile').update({ full_name: 'Changed' }).eq('user_id', target);
        await client.from('profile').delete().eq('user_id', target);
        await client.from('subject').update({ user_id: ownId }).eq('user_id', target);
        await client.from('subject').delete().eq('user_id', target);
      }
      expect((await readProfile(other.id))?.full_name).toBe('Other Person');
      expect(await readProfile(ownId)).not.toBeNull();
      await expect(countSubjects(other.id)).resolves.toBe(1);
      const droppedColumn = await admin
        .from('subject')
        .select('dnp_activated_at')
        .eq('user_id', other.id)
        .single();
      expect(droppedColumn.error).not.toBeNull();

      const stranger = randomUUID();
      await client.from('profile').insert({ user_id: stranger, full_name: 'Inserted' });
      await client.from('subject').insert({ user_id: ownId });
      await expect(readProfile(stranger)).resolves.toBeNull();
      await expect(countSubjects(ownId)).resolves.toBe(0);
    }

    // Reads the catalog, so a policy on any table fails here, even one that shows a user only their
    // own row, which the reads below pass when that user has no row yet. The two SELECT policies
    // existed for Realtime alone, and S-67 dropped them with it (D-225), so `public` now has none.
    it('gives the app no policy at all, with RLS on for every table (root invariant 14)', async () => {
      const policies = await owner`
        select tablename as table, policyname as name, cmd, roles::text[] as roles
        from pg_catalog.pg_policies where schemaname = 'public' order by tablename`;
      expect([...policies]).toEqual([]);
      const open = await owner`
        select relname from pg_catalog.pg_class
        where relnamespace = 'public'::regnamespace and relkind in ('r', 'p')
          and not relrowsecurity`;
      expect([...open]).toEqual([]);
    });

    // Most functions take the user as a parameter and check no caller, so one a phone could call
    // would act for anyone. active_event_role was the one exception, because the dropped policies
    // called it; with them gone the app may call nothing in `public` (D-225).
    it('lets the app call no function in public (root invariant 14)', async () => {
      const callable = await owner`
        select distinct p.proname as name
        from pg_catalog.pg_proc p
        cross join (values ('anon'), ('authenticated')) as app (role)
        where p.pronamespace = 'public'::regnamespace
          and has_function_privilege(app.role, p.oid, 'execute')`;
      expect([...callable]).toEqual([]);
    });

    // Realtime read its changes from `supabase_realtime`. The publication and the `realtime` schema
    // belong to the image and stay, but no table of ours is in any publication (D-225).
    it('puts no table of ours in a replication publication (root invariant 14)', async () => {
      const published = await owner`
        select pubname as publication, tablename as table
        from pg_catalog.pg_publication_tables where schemaname = 'public'
        order by pubname, tablename`;
      expect([...published]).toEqual([]);
    });

    it('shows the publishable key no rows and lets it write nothing', async () => {
      const own = await createNamedUser();
      await expectNoAccess(anon, own.id);
    });

    it('shows a signed-in user no rows, their own included, and lets them write nothing', async () => {
      const own = await createNamedUser();
      await expectNoAccess(await signedInClient(own), own.id);
    });

    it("reads the caller's profile through the API's service", async () => {
      const user = await createNamedUser('Service Reader');
      const find = createFindProfile(db);
      await expect(find(user.id)).resolves.toEqual({
        userId: user.id,
        fullName: 'Service Reader',
        avatarKey: null,
        dnpActive: false,
        notifyApproval: true,
        notifyAlbum: true,
      });
      await expect(find(randomUUID())).resolves.toBeNull();
    });

    it('verifies a token the project signed, locally, with an asymmetric key (arch §7)', async () => {
      const user = await createNamedUser();
      const session = await createServerClient(
        project.url,
        project.publishableKey,
      ).auth.signInWithPassword({ email: user.email, password: user.password });
      const accessToken = session.data.session?.access_token ?? '';

      const header = JSON.parse(
        Buffer.from(accessToken.split('.')[0] ?? '', 'base64url').toString(),
      ) as { alg?: string; kid?: string };
      expect(header.alg).toMatch(/^(ES|RS)256$/);
      expect(header.kid).toEqual(expect.any(String));

      const verify = createTokenVerifier(
        createServerClient(project.url, project.publishableKey),
        createKeyFetcher(project.url, project.publishableKey),
      );
      await expect(verify(accessToken)).resolves.toMatchObject({ id: user.id });
    });
  });
}
