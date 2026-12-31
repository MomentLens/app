import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  AuthApiError,
  AuthRefreshDiscardedError,
  AuthRetryableFetchError,
} from '@supabase/supabase-js';

import type * as ApiModule from '@/lib/api';

type Api = typeof ApiModule;

type SessionResult = {
  data: { session: { access_token: string } | null };
  error: Error | null;
};

// The three auth-js calls api.ts makes. Each test says what they answer.
const mockAuth = {
  getSession: jest.fn<() => Promise<SessionResult>>(),
  refreshSession: jest.fn<() => Promise<SessionResult>>(),
  signOut: jest.fn((_options?: { scope?: string }) => Promise.resolve({ error: null })),
};
jest.mock('@/lib/supabase', () => ({ supabase: { auth: mockAuth } }));

const BASE_URL = 'https://api.example.test/';
const originalFetch = globalThis.fetch;

describe('Admin venue QR endpoints (D-156)', () => {
  const eventId = '11111111-1111-4111-8111-111111111111';
  const venueId = '22222222-2222-4222-8222-222222222222';
  const qr = {
    venueId,
    venueName: 'Hall',
    payload: { kind: 'venue_check_in', version: 1, venueId, secret: 'a'.repeat(64) },
  };
  function signIn(id = 'A') {
    mockAuth.getSession.mockResolvedValue({
      data: { session: { access_token: 'token', user: { id } } } as SessionResult['data'],
      error: null,
    });
  }
  it('reads account-bound credentials and posts only the displayed secret', async () => {
    signIn();
    const api = loadApi(BASE_URL);
    const fetched = answers(200, { venueQrs: [qr] });
    globalThis.fetch = fetched;
    await expect(api.listVenueQrs('A', eventId)).resolves.toEqual({ venueQrs: [qr] });
    expect(fetched.mock.calls[0]?.[0]).toBe(`https://api.example.test/events/${eventId}/venue-qrs`);
    const rotated = answers(200, { venueQr: qr });
    globalThis.fetch = rotated;
    await api.regenerateVenueQr('A', eventId, venueId, { expectedSecret: qr.payload.secret });
    expect(rotated.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/events/${eventId}/venue-qrs/${venueId}/regenerate`,
    );
    expect(rotated.mock.calls[0]?.[1]?.body).toBe(
      JSON.stringify({ expectedSecret: qr.payload.secret }),
    );
  });
  it('refuses another account before either endpoint sends a request', async () => {
    signIn('B');
    const api = loadApi(BASE_URL);
    const fetched = answers(200, { venueQrs: [qr] });
    globalThis.fetch = fetched;
    await expect(api.listVenueQrs('A', eventId)).rejects.toBeInstanceOf(api.AccountChangedError);
    await expect(
      api.regenerateVenueQr('A', eventId, venueId, { expectedSecret: qr.payload.secret }),
    ).rejects.toBeInstanceOf(api.AccountChangedError);
    expect(fetched).not.toHaveBeenCalled();
  });
  it.each<[number, string]>([
    [403, 'not_member'],
    [403, 'wrong_role'],
    [404, 'not_found'],
    [409, 'venue_qr_changed'],
  ])('preserves %i %s without retry', async (status, code) => {
    signIn();
    const fetched = answers(status, { error: { code, message: 'refused' } });
    globalThis.fetch = fetched;
    await expect(
      loadApi(BASE_URL).regenerateVenueQr('A', eventId, venueId, {
        expectedSecret: qr.payload.secret,
      }),
    ).rejects.toMatchObject({ status, code });
    expect(fetched).toHaveBeenCalledTimes(1);
  });
  it('refuses a malformed secret or a replacement for another venue', async () => {
    signIn();
    const api = loadApi(BASE_URL);
    globalThis.fetch = answers(200, {
      venueQrs: [{ ...qr, payload: { ...qr.payload, secret: 'bad' } }],
    });
    await expect(api.listVenueQrs('A', eventId)).rejects.toBeInstanceOf(api.ApiError);
    globalThis.fetch = answers(200, {
      venueQr: { ...qr, venueId: eventId, payload: { ...qr.payload, venueId: eventId } },
    });
    await expect(
      api.regenerateVenueQr('A', eventId, venueId, { expectedSecret: qr.payload.secret }),
    ).rejects.toBeInstanceOf(api.ApiError);
  });
});

describe('Admin invite management endpoints (D-152)', () => {
  const owner = 'admin-a';
  const eventId = '11111111-1111-4111-8111-111111111111';
  const guest = {
    id: '22222222-2222-4222-8222-222222222222',
    role: 'guest',
    token: 'a'.repeat(43),
    code: 'K7Q2XP',
  };
  const photographer = {
    ...guest,
    id: '33333333-3333-4333-8333-333333333333',
    role: 'photographer',
    token: 'b'.repeat(43),
    code: 'M4T8RW',
  };
  const body = { role: 'guest' as const, expectedInviteId: guest.id };
  const replacement = { ...guest, id: '44444444-4444-4444-8444-444444444444' };
  function signIn(id = owner, token = 'token') {
    mockAuth.getSession.mockResolvedValue({
      data: { session: { access_token: token, user: { id } } } as SessionResult['data'],
      error: null,
    });
  }

  it('reads both roles through the authenticated event endpoint', async () => {
    signIn();
    const fetched = answers(200, { invites: [guest, photographer] });
    globalThis.fetch = fetched;
    await expect(loadApi(BASE_URL).listInvites(owner, eventId)).resolves.toEqual({
      invites: [guest, photographer],
    });
    expect(fetched.mock.calls[0]?.[0]).toBe(`https://api.example.test/events/${eventId}/invites`);
    expect(fetched.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: 'Bearer token' });
  });

  it.each([
    { invites: [guest] },
    { invites: [guest, guest] },
    { invites: [guest, photographer, guest] },
    { invites: [{ ...guest, token: 'bad' }, photographer] },
  ])('refuses missing or duplicate roles and malformed credentials', async (response) => {
    signIn();
    globalThis.fetch = answers(200, response);
    const api = loadApi(BASE_URL);
    await expect(api.listInvites(owner, eventId)).rejects.toBeInstanceOf(api.ApiError);
  });

  it('sends the role and displayed invite id in the POST body, without tokens in the path', async () => {
    signIn();
    const fetched = answers(200, { invite: replacement });
    globalThis.fetch = fetched;
    await expect(loadApi(BASE_URL).regenerateInvite(owner, eventId, body)).resolves.toEqual({
      invite: replacement,
    });
    expect(fetched.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/events/${eventId}/invites/regenerate`,
    );
    expect(fetched.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(JSON.parse(fetched.mock.calls[0]?.[1]?.body as string)).toEqual(body);
  });

  it('refuses a malformed or wrong-role replacement', async () => {
    signIn();
    globalThis.fetch = answers(200, { invite: photographer });
    const api = loadApi(BASE_URL);
    await expect(api.regenerateInvite(owner, eventId, body)).rejects.toBeInstanceOf(api.ApiError);
    globalThis.fetch = answers(200, { invite: { ...replacement, code: 'INVALID' } });
    await expect(api.regenerateInvite(owner, eventId, body)).rejects.toBeInstanceOf(api.ApiError);
  });

  it('preserves invite_changed for the caller and never retries a conflict', async () => {
    signIn();
    const fetched = answers(409, { error: { code: 'invite_changed', message: 'changed' } });
    globalThis.fetch = fetched;
    await expect(loadApi(BASE_URL).regenerateInvite(owner, eventId, body)).rejects.toMatchObject({
      code: 'invite_changed',
      status: 409,
    });
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it('never retries a replacement timeout', async () => {
    jest.useFakeTimers();
    signIn();
    const fetched = neverAnswers();
    globalThis.fetch = fetched;
    const outcome = loadApi(BASE_URL)
      .regenerateInvite(owner, eventId, body)
      .catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(await outcome).toMatchObject({ timedOut: true });
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it('refuses both calls without a session or under another account', async () => {
    const fetched = answers(200, { invites: [guest, photographer] });
    globalThis.fetch = fetched;
    const api = loadApi(BASE_URL);
    mockAuth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    await expect(api.listInvites(owner, eventId)).rejects.toMatchObject({ code: 'no_session' });
    await expect(api.regenerateInvite(owner, eventId, body)).rejects.toMatchObject({
      code: 'no_session',
    });
    signIn('admin-b');
    await expect(api.listInvites(owner, eventId)).rejects.toBeInstanceOf(api.AccountChangedError);
    await expect(api.regenerateInvite(owner, eventId, body)).rejects.toBeInstanceOf(
      api.AccountChangedError,
    );
    expect(fetched).not.toHaveBeenCalled();
  });

  it('allows one resend after a refused 401, with the same expected id', async () => {
    signIn();
    mockAuth.refreshSession.mockResolvedValue({
      data: { session: { access_token: 'fresh', user: { id: owner } } } as SessionResult['data'],
      error: null,
    });
    const fetched = answers(200, { invite: replacement });
    fetched.mockResolvedValueOnce({ status: 401 } as Response);
    globalThis.fetch = fetched;
    await loadApi(BASE_URL).regenerateInvite(owner, eventId, body);
    expect(fetched).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetched.mock.calls[1]?.[1]?.body as string)).toEqual(body);
  });
});

// api.ts reads EXPO_PUBLIC_API_URL once, when the module loads, so each test loads its own copy
// with the environment it needs. It loads through jest.requireActual inside isolateModules rather
// than a dynamic import(), which babel-preset-expo leaves untransformed and Jest's CommonJS
// runtime cannot run.
function loadApi(url: string | undefined): Api {
  if (url === undefined) {
    delete process.env.EXPO_PUBLIC_API_URL;
  } else {
    process.env.EXPO_PUBLIC_API_URL = url;
  }
  let api: Api | undefined;
  jest.isolateModules(() => {
    api = jest.requireActual<Api>('@/lib/api');
  });
  if (api === undefined) {
    throw new Error('lib/api did not load');
  }
  return api;
}

function healthBody(status: 'ok' | 'degraded', database: 'ok' | 'error') {
  return { status, database, checkedAt: new Date().toISOString() };
}

function answers(status: number, body: unknown) {
  return jest.fn<typeof fetch>(() =>
    Promise.resolve({ status, json: () => Promise.resolve(body) } as unknown as Response),
  );
}

// What a captive portal or an error page looks like to the client: a status, and a body that is
// not JSON.
function answersWithHtml(status: number) {
  return jest.fn<typeof fetch>(() =>
    Promise.resolve({
      status,
      json: () => Promise.reject(new SyntaxError('Unexpected token <')),
    } as unknown as Response),
  );
}

// Never answers, but rejects the way a real fetch does once its signal aborts.
function neverAnswers() {
  return jest.fn<typeof fetch>(
    (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
        );
      }),
  );
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  jest.useRealTimers();
  jest.clearAllMocks();
  delete process.env.EXPO_PUBLIC_API_URL;
});

describe('pending approval endpoints', () => {
  const eventId = '0b6f1c2a-3d4e-4f5a-8b9c-0d1e2f3a4b5c';
  const userId = '11111111-1111-4111-8111-111111111111';
  const targets = [{ userId, expectedVersion: 'opaque-1' }];
  const membership = { userId, role: 'guest', status: 'active', accessVersion: 'opaque-2' };
  function signIn() {
    mockAuth.getSession.mockResolvedValue({
      data: { session: { access_token: 'token' } },
      error: null,
    });
  }
  it('encodes an opaque list cursor and parses the available Guest places', async () => {
    signIn();
    const body = { requests: [], nextCursor: null, guestPlacesLeft: 0 };
    const fetched = answers(200, body);
    globalThis.fetch = fetched;
    await expect(
      loadApi(BASE_URL).listPendingRequests(eventId, { cursor: 'a/b+=' }),
    ).resolves.toEqual(body);
    expect(fetched.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/events/${eventId}/join-requests?cursor=a%2Fb%2B%3D`,
    );
    expect(fetched.mock.calls[0]?.[1]?.body).toBeUndefined();
  });
  it.each(['approveRequests', 'rejectRequests', 'blockRequest'] as const)(
    'sends %s once with the loaded version and parses its response',
    async (method) => {
      signIn();
      const status =
        method === 'approveRequests'
          ? 'active'
          : method === 'rejectRequests'
            ? 'removed'
            : 'blocked';
      const result =
        method === 'blockRequest'
          ? { membership: { ...membership, status } }
          : { memberships: [{ ...membership, status }] };
      const fetched = answers(200, result);
      globalThis.fetch = fetched;
      const api = loadApi(BASE_URL);
      await expect(
        method === 'blockRequest'
          ? api.blockRequest(eventId, userId, { expectedVersion: 'opaque-1' })
          : api[method](eventId, { targets }),
      ).resolves.toEqual(result);
      expect(fetched.mock.calls[0]?.[0]).toBe(
        `https://api.example.test/events/${eventId}/join-requests/${method === 'blockRequest' ? `${userId}/block` : method === 'approveRequests' ? 'approve' : 'reject'}`,
      );
      expect(fetched.mock.calls[0]?.[1]?.method).toBe('POST');
      expect(JSON.parse(fetched.mock.calls[0]?.[1]?.body as string)).toEqual(
        method === 'blockRequest' ? { expectedVersion: 'opaque-1' } : { targets },
      );
      expect(fetched).toHaveBeenCalledTimes(1);
    },
  );
  it.each(['approveRequests', 'rejectRequests', 'blockRequest'] as const)(
    'allows %s one resend only after Auth refuses it with 401',
    async (method) => {
      signIn();
      mockAuth.refreshSession.mockResolvedValue({
        data: { session: { access_token: 'fresh' } },
        error: null,
      });
      const status =
        method === 'approveRequests'
          ? 'active'
          : method === 'rejectRequests'
            ? 'removed'
            : 'blocked';
      const result =
        method === 'blockRequest'
          ? { membership: { ...membership, status } }
          : { memberships: [{ ...membership, status }] };
      const fetched = answers(401, { error: { code: 'no_session', message: 'expired' } });
      fetched
        .mockImplementationOnce(answers(401, { error: { code: 'no_session', message: 'expired' } }))
        .mockImplementationOnce(answers(200, result));
      globalThis.fetch = fetched;
      const api = loadApi(BASE_URL);
      await (method === 'blockRequest'
        ? api.blockRequest(eventId, userId, { expectedVersion: 'opaque-1' })
        : api[method](eventId, { targets }));
      expect(fetched).toHaveBeenCalledTimes(2);
      expect(fetched.mock.calls[1]?.[1]?.body).toBe(fetched.mock.calls[0]?.[1]?.body);
      expect((fetched.mock.calls[1]?.[1]?.headers as Record<string, string>).Authorization).toBe(
        'Bearer fresh',
      );
    },
  );
  it.each([409, 422, 500])('does not resend an approval after a %s answer', async (status) => {
    signIn();
    const fetched = answers(status, {
      error: {
        code:
          status === 409 ? 'membership_changed' : status === 422 ? 'event_full' : 'internal_error',
        message: 'x',
      },
    });
    globalThis.fetch = fetched;
    await expect(loadApi(BASE_URL).approveRequests(eventId, { targets })).rejects.toMatchObject({
      status,
    });
    expect(fetched).toHaveBeenCalledTimes(1);
  });
  it('treats a malformed success as uncertain and sends no second write', async () => {
    signIn();
    const fetched = answers(200, { memberships: [{ ...membership, status: 'pending' }] });
    globalThis.fetch = fetched;
    await expect(loadApi(BASE_URL).approveRequests(eventId, { targets })).rejects.toMatchObject({
      status: 200,
    });
    expect(fetched).toHaveBeenCalledTimes(1);
  });
});

describe('attendee endpoints', () => {
  const eventId = '0b6f1c2a-3d4e-4f5a-8b9c-0d1e2f3a4b5c';
  const userId = '11111111-1111-4111-8111-111111111111';
  const target = {
    userId,
    fullName: 'Hamza Siddiqui',
    verification: { everySubEvent: false, subEventIds: [] },
    role: 'guest',
    requestedAt: '2026-10-02T13:00:00.000Z',
    accessVersion: 'opaque-1',
    avatar: null,
  };

  function signIn() {
    mockAuth.getSession.mockResolvedValue({
      data: { session: { access_token: 'token' } },
      error: null,
    });
  }

  it('encodes literal search text and opaque cursors without changing them', async () => {
    signIn();
    const fetchMock = answers(200, { attendees: [target], nextCursor: 'next' });
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);
    await expect(
      api.listAttendees(eventId, { search: '% &Ali_+', role: 'guest', cursor: 'a/b+=' }),
    ).resolves.toEqual({ attendees: [target], nextCursor: 'next' });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/events/${eventId}/attendees?search=%25%20%26Ali_%2B&role=guest&cursor=a%2Fb%2B%3D`,
    );
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBeUndefined();
  });

  it('carries the selected sub-event and check-in filter, and rejects missing server coverage', async () => {
    signIn();
    const fetchMock = answers(200, { attendees: [target], nextCursor: null });
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);
    await api.listAttendees(eventId, { subEventId: userId, checkIn: 'not_checked_in' });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://api.example.test/events/' +
        eventId +
        '/attendees?subEventId=' +
        userId +
        '&checkIn=not_checked_in',
    );
    const { verification: _coverage, ...missingCoverage } = target;
    globalThis.fetch = answers(200, { attendees: [missingCoverage], nextCursor: null });
    await expect(api.listAttendees(eventId)).rejects.toBeInstanceOf(api.ApiError);
  });

  it('posts manual check-in with only the expected version and parses the first timestamp', async () => {
    signIn();
    const grant = {
      membership: { userId, role: 'guest', status: 'active', accessVersion: 'opaque-1' },
      adminVerifiedAt: '2026-10-12T12:30:00.000Z',
    };
    const fetchMock = answers(200, grant);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);
    await expect(
      api.forceVerifyAttendee(eventId, userId, { expectedVersion: 'opaque-1' }),
    ).resolves.toEqual(grant);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://api.example.test/events/' + eventId + '/attendees/' + userId + '/force-verify',
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual({
      expectedVersion: 'opaque-1',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    globalThis.fetch = answers(200, { ...grant, adminVerifiedAt: 'invalid' });
    await expect(
      api.forceVerifyAttendee(eventId, userId, { expectedVersion: 'opaque-1' }),
    ).rejects.toBeInstanceOf(api.ApiError);
  });

  it.each([
    [403, 'not_member'],
    [403, 'wrong_role'],
    [404, 'not_found'],
    [409, 'membership_changed'],
    [500, 'internal_error'],
  ])('preserves manual check-in refusal %i %s without another write', async (status, code) => {
    signIn();
    const fetchMock = answers(status as number, { error: { code, message: 'Refused' } });
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);
    const error = await api
      .forceVerifyAttendee(eventId, userId, { expectedVersion: 'old' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(api.ApiError);
    expect(error).toMatchObject({ status, code });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('resends manual check-in once after a 401 with the same version', async () => {
    signIn();
    mockAuth.refreshSession.mockResolvedValue({
      data: { session: { access_token: 'fresh' } },
      error: null,
    });
    let calls = 0;
    const grant = {
      membership: { userId, role: 'guest', status: 'active', accessVersion: 'opaque-1' },
      adminVerifiedAt: '2026-10-12T12:30:00.000Z',
    };
    const fetchMock = jest.fn<typeof fetch>(() => {
      const first = calls++ === 0;
      return Promise.resolve({
        status: first ? 401 : 200,
        json: () =>
          Promise.resolve(first ? { error: { code: 'no_session', message: 'No session' } } : grant),
      } as Response);
    });
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);
    await expect(
      api.forceVerifyAttendee(eventId, userId, { expectedVersion: 'opaque-1' }),
    ).resolves.toEqual(grant);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map((call) => JSON.parse(call[1]?.body as string))).toEqual([
      { expectedVersion: 'opaque-1' },
      { expectedVersion: 'opaque-1' },
    ]);
  });

  it.each(['changeAttendeeRole', 'removeAttendee', 'blockAttendee'] as const)(
    'sends %s with only the action body and parses the shared response',
    async (method) => {
      signIn();
      const status =
        method === 'removeAttendee' ? 'removed' : method === 'blockAttendee' ? 'blocked' : 'active';
      const role = method === 'changeAttendeeRole' ? 'photographer' : 'guest';
      const membership = { userId, role, status, accessVersion: 'opaque-2' };
      const fetchMock = answers(200, { membership });
      globalThis.fetch = fetchMock;
      const api = loadApi(BASE_URL);
      const body =
        method === 'changeAttendeeRole'
          ? { expectedVersion: 'opaque-1', role: 'photographer' as const }
          : { expectedVersion: 'opaque-1' };
      const result =
        method === 'changeAttendeeRole'
          ? await api.changeAttendeeRole(eventId, userId, { ...body, role: 'photographer' })
          : await api[method](eventId, userId, body);
      expect(result).toEqual({ membership });
      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        `https://api.example.test/events/${eventId}/attendees/${userId}/${method === 'changeAttendeeRole' ? 'role' : method === 'removeAttendee' ? 'remove' : 'block'}`,
      );
      expect(fetchMock.mock.calls[0]?.[1]?.method).toBe(
        method === 'changeAttendeeRole' ? 'PATCH' : 'POST',
      );
      expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual(body);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  // A 401 comes from the auth check before the handler runs, so nothing was written and the one
  // resend after an Auth refresh is safe. It is not a retry of an uncertain write (D-143).
  it.each(['changeAttendeeRole', 'removeAttendee', 'blockAttendee'] as const)(
    'resends %s once after a 401 Auth refresh with the same version',
    async (method) => {
      signIn();
      mockAuth.refreshSession.mockResolvedValue({
        data: { session: { access_token: 'fresh' } },
        error: null,
      });
      const status =
        method === 'removeAttendee' ? 'removed' : method === 'blockAttendee' ? 'blocked' : 'active';
      const membership = { userId, role: 'guest', status, accessVersion: 'opaque-2' };
      const replies = [
        { status: 401, body: { error: { code: 'no_session', message: 'No session' } } },
        { status: 200, body: { membership } },
      ];
      const fetchMock = jest.fn<typeof fetch>(() => {
        const reply = replies.shift()!;
        return Promise.resolve({
          status: reply.status,
          json: () => Promise.resolve(reply.body),
        } as unknown as Response);
      });
      globalThis.fetch = fetchMock;
      const api = loadApi(BASE_URL);
      const result =
        method === 'changeAttendeeRole'
          ? await api.changeAttendeeRole(eventId, userId, {
              expectedVersion: 'opaque-1',
              role: 'guest',
            })
          : await api[method](eventId, userId, { expectedVersion: 'opaque-1' });
      expect(result).toEqual({ membership });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(mockAuth.refreshSession).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[1]?.[1]?.body).toBe(fetchMock.mock.calls[0]?.[1]?.body);
      expect((fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>).Authorization).toBe(
        'Bearer fresh',
      );
    },
  );

  it('does not resend an attendee write after any answer but a 401', async () => {
    signIn();
    const fetchMock = answers(500, { error: { code: 'internal_error', message: 'x' } });
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);
    await expect(
      api.removeAttendee(eventId, userId, { expectedVersion: 'opaque-1' }),
    ).rejects.toMatchObject({ status: 500 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps membership_changed for the action layer and hides the server message', async () => {
    signIn();
    globalThis.fetch = answers(409, {
      error: { code: 'membership_changed', message: 'private diagnostic' },
    });
    const api = loadApi(BASE_URL);
    await expect(
      api.removeAttendee(eventId, userId, { expectedVersion: 'old' }),
    ).rejects.toMatchObject({ code: 'membership_changed', status: 409 });
    await expect(
      api.removeAttendee(eventId, userId, { expectedVersion: 'old' }),
    ).rejects.not.toThrow('private diagnostic');
  });

  it('rejects an unrecognized success body rather than assuming a write failed', async () => {
    signIn();
    globalThis.fetch = answers(200, { membership: { userId } });
    const api = loadApi(BASE_URL);
    await expect(
      api.blockAttendee(eventId, userId, { expectedVersion: 'old' }),
    ).rejects.toMatchObject({ status: 200 });
  });
});

describe('getHealth', () => {
  it('returns the body for 200 and does not double the trailing slash in the base URL', async () => {
    const fetchMock = answers(200, healthBody('ok', 'ok'));
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.getHealth()).resolves.toMatchObject({ status: 'ok', database: 'ok' });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.example.test/health');
  });

  it('returns a degraded body for 503 instead of throwing, because the API did answer', async () => {
    globalThis.fetch = answers(503, healthBody('degraded', 'error'));
    const api = loadApi(BASE_URL);

    await expect(api.getHealth()).resolves.toMatchObject({
      status: 'degraded',
      database: 'error',
    });
  });

  it('throws ApiError carrying the status for any other status', async () => {
    globalThis.fetch = answersWithHtml(502);
    const api = loadApi(BASE_URL);

    const error = await api.getHealth().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(api.ApiError);
    expect((error as InstanceType<Api['ApiError']>).status).toBe(502);
  });

  it('throws ApiError when a 200 is not JSON, which is what a captive portal sends', async () => {
    globalThis.fetch = answersWithHtml(200);
    const api = loadApi(BASE_URL);

    const error = await api.getHealth().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(api.ApiError);
    expect((error as Error).message).toBe('GET /health answered with something other than JSON.');
  });

  it('throws ApiError when the JSON does not match the shared schema', async () => {
    globalThis.fetch = answers(200, { status: 'fine' });
    const api = loadApi(BASE_URL);

    const error = await api.getHealth().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(api.ApiError);
    expect((error as Error).message).toBe(
      'GET /health answered with a body this app does not understand.',
    );
  });

  it('throws ApiError when the request cannot reach the API', async () => {
    globalThis.fetch = jest.fn<typeof fetch>(() =>
      Promise.reject(new TypeError('Network request failed')),
    );
    const api = loadApi(BASE_URL);

    const error = await api.getHealth().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(api.ApiError);
    // Nothing reached the API, so nothing it would have written can have landed.
    expect((error as InstanceType<Api['ApiError']>).timedOut).toBe(false);
  });

  it('times out with ApiError at 10 seconds, not before', async () => {
    jest.useFakeTimers();
    globalThis.fetch = neverAnswers();
    const api = loadApi(BASE_URL);

    let settled = false;
    const result = api.getHealth().catch((e: unknown) => {
      settled = true;
      return e;
    });

    await jest.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);

    await jest.advanceTimersByTimeAsync(1);
    const error = await result;
    expect(error).toBeInstanceOf(api.ApiError);
    expect((error as Error).message).toBe('The API did not answer within 10 seconds.');
    // The request went out, so a write may have landed (features/manage/settings.ts saveProblem).
    expect((error as InstanceType<Api['ApiError']>).timedOut).toBe(true);
  });

  it('hands a caller abort back as the AbortError itself, not as an ApiError', async () => {
    globalThis.fetch = neverAnswers();
    const api = loadApi(BASE_URL);
    const controller = new AbortController();

    const result = api.getHealth(controller.signal).catch((e: unknown) => e);
    controller.abort();
    const error = await result;

    expect(error).not.toBeInstanceOf(api.ApiError);
    expect((error as Error).name).toBe('AbortError');
  });

  it('throws ApiError before making any request when EXPO_PUBLIC_API_URL is missing', async () => {
    const fetchMock = answers(200, healthBody('ok', 'ok'));
    globalThis.fetch = fetchMock;
    const api = loadApi(undefined);

    const error = await api.getHealth().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(api.ApiError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('getMyProfile', () => {
  const USER_ID = '5f3a4c2e-8b1d-4e6f-9a7c-2d1e0b3f4a5c';
  const profile = {
    userId: USER_ID,
    fullName: 'Ayesha Khan',
    avatar: null,
    consentRequired: false,
    notifyApproval: true,
    notifyAlbum: true,
  };

  function signedIn(accessToken: string): SessionResult {
    return { data: { session: { access_token: accessToken } }, error: null };
  }

  function noSession(error: Error | null): SessionResult {
    return { data: { session: null }, error };
  }

  function noSessionBody() {
    return { error: { code: 'no_session', message: 'Missing, invalid or expired access token' } };
  }

  // Answers each call with the next status and body in the list.
  function answersInTurn(...answers: [number, unknown][]) {
    let call = 0;
    return jest.fn<typeof fetch>(() => {
      const [status, body] = answers[Math.min(call, answers.length - 1)]!;
      call += 1;
      return Promise.resolve({
        status,
        json: () => Promise.resolve(body),
      } as unknown as Response);
    });
  }

  function authorizationOf(fetchMock: ReturnType<typeof answersInTurn>, call: number) {
    const init = fetchMock.mock.calls[call]?.[1];
    return (init?.headers as Record<string, string> | undefined)?.Authorization;
  }

  it('sends the access token as a Bearer header and returns the parsed profile', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    const fetchMock = answersInTurn([200, profile]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.getMyProfile()).resolves.toEqual(profile);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.example.test/profiles/me');
    expect(authorizationOf(fetchMock, 0)).toBe('Bearer token-1');
  });

  it('refreshes once on a 401 and retries once with the new token', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    mockAuth.refreshSession.mockResolvedValue(signedIn('token-2'));
    const fetchMock = answersInTurn([401, noSessionBody()], [200, profile]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.getMyProfile()).resolves.toEqual(profile);
    expect(mockAuth.refreshSession).toHaveBeenCalledTimes(1);
    expect(authorizationOf(fetchMock, 1)).toBe('Bearer token-2');
    expect(mockAuth.signOut).not.toHaveBeenCalled();
  });

  it('gives a live connection its address and token, and a new token for one that ran out (D-223)', async () => {
    const signedInAs = (token: string, id = 'A') =>
      ({
        data: { session: { access_token: token, user: { id } } },
        error: null,
      }) as unknown as SessionResult;
    mockAuth.getSession.mockResolvedValue(signedInAs('token-1'));
    mockAuth.refreshSession.mockResolvedValue(signedInAs('token-2'));
    const api = loadApi(BASE_URL);
    const url = 'wss://api.example.test/events/event/live';

    await expect(api.liveConnection('event', 'A')).resolves.toEqual({ url, token: 'token-1' });
    await expect(api.liveConnection('event', 'A', 'older')).resolves.toEqual({
      url,
      token: 'token-1',
    });
    expect(mockAuth.refreshSession).not.toHaveBeenCalled();
    await expect(api.liveConnection('event', 'A', 'token-1')).resolves.toEqual({
      url,
      token: 'token-2',
    });
    mockAuth.getSession.mockResolvedValue(signedInAs('token-3', 'B'));
    await expect(api.liveConnection('event', 'A')).rejects.toBeInstanceOf(api.AccountChangedError);
  });

  it('signs this device out when Supabase rejects the refresh token, which shows Forced Logout', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    mockAuth.refreshSession.mockResolvedValue(
      noSession(new AuthApiError('Invalid Refresh Token', 400, 'refresh_token_not_found')),
    );
    const fetchMock = answersInTurn([401, noSessionBody()]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    const error = await api.getMyProfile().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(api.ApiError);
    expect((error as InstanceType<Api['ApiError']>).code).toBe('no_session');
    expect(mockAuth.signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never signs out when the refresh fails for lack of network', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    mockAuth.refreshSession.mockResolvedValue(
      noSession(new AuthRetryableFetchError('Network request failed', 0)),
    );
    globalThis.fetch = answersInTurn([401, noSessionBody()]);
    const api = loadApi(BASE_URL);

    const error = await api.getMyProfile().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(api.ApiError);
    expect((error as InstanceType<Api['ApiError']>).status).toBeUndefined();
    expect(mockAuth.signOut).not.toHaveBeenCalled();
  });

  it('never signs out when Supabase rate-limits the refresh, which says nothing about the token', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    mockAuth.refreshSession.mockResolvedValue(
      noSession(new AuthApiError('Request rate limit reached', 429, 'over_request_rate_limit')),
    );
    globalThis.fetch = answersInTurn([401, noSessionBody()]);
    const api = loadApi(BASE_URL);

    await expect(api.getMyProfile()).rejects.toBeInstanceOf(api.ApiError);
    expect(mockAuth.signOut).not.toHaveBeenCalled();
  });

  it('shows an error without signing out when the retry is still 401', async () => {
    // Supabase accepted the refresh, so the session is alive and the API is the one refusing it,
    // as it does for a token with no profile row (S-01 card, decided at build mobile).
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    mockAuth.refreshSession.mockResolvedValue(signedIn('token-2'));
    const fetchMock = answersInTurn([401, noSessionBody()], [401, noSessionBody()]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    const error = await api.getMyProfile().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(api.ApiError);
    expect((error as InstanceType<Api['ApiError']>).status).toBe(401);
    expect((error as InstanceType<Api['ApiError']>).code).toBe('no_session');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mockAuth.refreshSession).toHaveBeenCalledTimes(1);
    expect(mockAuth.signOut).not.toHaveBeenCalled();
  });

  it('retries with the session another refresh left when this one was discarded', async () => {
    mockAuth.getSession
      .mockResolvedValueOnce(signedIn('token-1'))
      .mockResolvedValueOnce(signedIn('token-3'));
    mockAuth.refreshSession.mockResolvedValue(noSession(new AuthRefreshDiscardedError()));
    const fetchMock = answersInTurn([401, noSessionBody()], [200, profile]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.getMyProfile()).resolves.toEqual(profile);
    expect(authorizationOf(fetchMock, 1)).toBe('Bearer token-3');
    expect(mockAuth.signOut).not.toHaveBeenCalled();
  });

  it('throws a network ApiError without calling the API when the token cannot be refreshed offline', async () => {
    mockAuth.getSession.mockResolvedValue(
      noSession(new AuthRetryableFetchError('Network request failed', 0)),
    );
    const fetchMock = answersInTurn([200, profile]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    const error = await api.getMyProfile().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(api.ApiError);
    expect((error as InstanceType<Api['ApiError']>).status).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockAuth.signOut).not.toHaveBeenCalled();
  });

  it('throws no_session without calling the API when nobody is signed in', async () => {
    mockAuth.getSession.mockResolvedValue(noSession(null));
    const fetchMock = answersInTurn([200, profile]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    const error = await api.getMyProfile().catch((e: unknown) => e);
    expect((error as InstanceType<Api['ApiError']>).code).toBe('no_session');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads the code from an ErrorResponse body', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answersInTurn([
      500,
      { error: { code: 'internal_error', message: 'Something went wrong' } },
    ]);
    const api = loadApi(BASE_URL);

    const error = await api.getMyProfile().catch((e: unknown) => e);
    expect((error as InstanceType<Api['ApiError']>).status).toBe(500);
    expect((error as InstanceType<Api['ApiError']>).code).toBe('internal_error');
  });

  it('falls back to the status when the error body carries a code this build has never heard of', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answersInTurn([409, { error: { code: 'from_the_future', message: '' } }]);
    const api = loadApi(BASE_URL);

    const error = await api.getMyProfile().catch((e: unknown) => e);
    expect((error as InstanceType<Api['ApiError']>).status).toBe(409);
    expect((error as InstanceType<Api['ApiError']>).code).toBeUndefined();
  });

  it('throws ApiError when a 200 body does not match ProfileResponse', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answersInTurn([200, { userId: 'not-a-uuid', fullName: '', avatar: null }]);
    const api = loadApi(BASE_URL);

    const error = await api.getMyProfile().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(api.ApiError);
    expect((error as Error).message).toBe(
      'GET /profiles/me answered with a body this app does not understand.',
    );
  });
});

describe('event endpoints', () => {
  const EVENT_ID = '0b6f1c2a-3d4e-4f5a-8b9c-0d1e2f3a4b5c';
  const UPLOAD_ID = '7c8d9e0f-1a2b-4c3d-9e4f-5a6b7c8d9e0f';
  const event = {
    id: EVENT_ID,
    name: "Ayesha & Omar's Wedding",
    type: 'wedding',
    role: 'admin',
    cover: null,
    startsAt: '2026-10-03T13:00:00.000Z',
    endsAt: '2026-10-03T18:00:00.000Z',
    archivedAt: null,
    albumOpen: false,
    deletedAt: null,
  };
  const createRequest = {
    requestId: 'e1f2a3b4-c5d6-4e7f-8a9b-0c1d2e3f4a5b',
    name: "Ayesha & Omar's Wedding",
    type: 'wedding' as const,
    approvalMode: 'auto' as const,
    venues: [{ name: 'Pearl Continental', lat: 31.5546, lng: 74.3572 }],
    subEvents: [
      {
        name: 'Nikkah',
        startsAt: '2026-10-03T13:00:00.000Z',
        endsAt: '2026-10-03T18:00:00.000Z',
        venueIndex: 0,
        verificationRadiusM: 200,
      },
    ],
  };

  function signedIn(accessToken: string): SessionResult {
    return { data: { session: { access_token: accessToken } }, error: null };
  }

  function answersInTurn(...answers: [number, unknown][]) {
    let call = 0;
    return jest.fn<typeof fetch>(() => {
      const [status, body] = answers[Math.min(call, answers.length - 1)]!;
      call += 1;
      return Promise.resolve({
        status,
        json: () => Promise.resolve(body),
      } as unknown as Response);
    });
  }

  function initOf(fetchMock: ReturnType<typeof answersInTurn>, call: number) {
    return fetchMock.mock.calls[call]?.[1] ?? {};
  }

  function headersOf(fetchMock: ReturnType<typeof answersInTurn>, call: number) {
    return (initOf(fetchMock, call).headers ?? {}) as Record<string, string>;
  }

  function errorBody(code: string) {
    return { error: { code, message: 'refused' } };
  }

  it('POSTs the create request as JSON with the access token and returns the new event', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    const fetchMock = answersInTurn([201, { event }]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.createEvent(createRequest)).resolves.toEqual({ event });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.example.test/events');
    expect(initOf(fetchMock, 0).method).toBe('POST');
    expect(headersOf(fetchMock, 0)).toMatchObject({
      Authorization: 'Bearer token-1',
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(initOf(fetchMock, 0).body as string)).toEqual(createRequest);
  });

  it('accepts a 200, which is the API returning the first event for a repeated requestId', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answersInTurn([200, { event }]);
    const api = loadApi(BASE_URL);

    await expect(api.createEvent(createRequest)).resolves.toEqual({ event });
  });

  it('resends the same body, requestId included, when it retries after a 401', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    mockAuth.refreshSession.mockResolvedValue(signedIn('token-2'));
    const fetchMock = answersInTurn([401, errorBody('no_session')], [201, { event }]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.createEvent(createRequest)).resolves.toEqual({ event });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(initOf(fetchMock, 1).method).toBe('POST');
    expect(initOf(fetchMock, 1).body).toBe(initOf(fetchMock, 0).body);
    expect(headersOf(fetchMock, 1).Authorization).toBe('Bearer token-2');
  });

  it('throws invalid_request for a 400, so the wizard can say the details were refused', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answersInTurn([400, errorBody('invalid_request')]);
    const api = loadApi(BASE_URL);

    const error = await api.createEvent(createRequest).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(api.ApiError);
    expect((error as InstanceType<Api['ApiError']>).status).toBe(400);
    expect((error as InstanceType<Api['ApiError']>).code).toBe('invalid_request');
  });

  it('throws duplicate for a 409 and never reads an event out of it', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answersInTurn([409, errorBody('duplicate')]);
    const api = loadApi(BASE_URL);

    const error = await api.createEvent(createRequest).catch((e: unknown) => e);
    expect((error as InstanceType<Api['ApiError']>).code).toBe('duplicate');
  });

  it('GETs the caller events and returns them parsed', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    const listed = { ...event, lastViewedAt: null, latestActivityAt: '2026-10-03T14:05:00.000Z' };
    const fetchMock = answersInTurn([200, { events: [listed], joinRequests: [] }]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.listEvents()).resolves.toEqual({ events: [listed], joinRequests: [] });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.example.test/events');
    expect(initOf(fetchMock, 0).method).toBe('GET');
    expect(initOf(fetchMock, 0).body).toBeUndefined();
  });

  it('refuses a list whose cover has no cache key, since the app never caches under the URL', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answersInTurn([
      200,
      {
        events: [{ ...event, cover: { url: 'https://r2.example.test/a.jpg' } }],
        joinRequests: [],
      },
    ]);
    const api = loadApi(BASE_URL);

    await expect(api.listEvents()).rejects.toBeInstanceOf(api.ApiError);
  });

  it('asks for a cover upload with a bodyless POST on the event path', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    const upload = { uploadId: UPLOAD_ID, uploadUrl: 'https://r2.example.test/put?sig=1' };
    const fetchMock = answersInTurn([200, upload]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.createCoverUpload(EVENT_ID)).resolves.toEqual(upload);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/events/${EVENT_ID}/cover-upload`,
    );
    expect(initOf(fetchMock, 0).method).toBe('POST');
    expect(initOf(fetchMock, 0).body).toBeUndefined();
    expect(headersOf(fetchMock, 0)['Content-Type']).toBeUndefined();
  });

  it('throws wrong_role when a member who is not the Admin asks for a cover upload', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answersInTurn([403, errorBody('wrong_role')]);
    const api = loadApi(BASE_URL);

    const error = await api.createCoverUpload(EVENT_ID).catch((e: unknown) => e);
    expect((error as InstanceType<Api['ApiError']>).code).toBe('wrong_role');
  });

  it('sets the cover by sending the uploadId alone, never a key or a URL (root invariant 12)', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    const cover = { url: 'https://r2.example.test/get?sig=2', cacheKey: 'events/x/cover_y.jpg' };
    const fetchMock = answersInTurn([200, { cover }]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.setEventCover(EVENT_ID, UPLOAD_ID)).resolves.toEqual({ cover });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`https://api.example.test/events/${EVENT_ID}/cover`);
    expect(initOf(fetchMock, 0).method).toBe('PUT');
    expect(JSON.parse(initOf(fetchMock, 0).body as string)).toEqual({ uploadId: UPLOAD_ID });
  });

  it('throws upload_missing when the API cannot find the uploaded cover in R2', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answersInTurn([409, errorBody('upload_missing')]);
    const api = loadApi(BASE_URL);

    const error = await api.setEventCover(EVENT_ID, UPLOAD_ID).catch((e: unknown) => e);
    expect((error as InstanceType<Api['ApiError']>).code).toBe('upload_missing');
  });
});

describe('invite endpoints', () => {
  const EVENT_ID = '0b6f1c2a-3d4e-4f5a-8b9c-0d1e2f3a4b5c';
  const TOKEN = 'a'.repeat(43);
  const preview = {
    role: 'guest',
    event: {
      id: EVENT_ID,
      name: "Ayesha & Omar's Wedding",
      cover: null,
      startsAt: '2026-10-03T13:00:00.000Z',
      endsAt: '2026-10-04T18:00:00.000Z',
      venueNames: ['Pearl Continental', 'Nishat Hotel'],
    },
    membership: null,
  };

  function signedIn(accessToken: string): SessionResult {
    return { data: { session: { access_token: accessToken } }, error: null };
  }

  function answersInTurn(...answers: [number, unknown][]) {
    let call = 0;
    return jest.fn<typeof fetch>(() => {
      const [status, body] = answers[Math.min(call, answers.length - 1)]!;
      call += 1;
      return Promise.resolve({
        status,
        json: () => Promise.resolve(body),
      } as unknown as Response);
    });
  }

  function initOf(fetchMock: ReturnType<typeof answersInTurn>, call: number) {
    return fetchMock.mock.calls[call]?.[1] ?? {};
  }

  function headersOf(fetchMock: ReturnType<typeof answersInTurn>, call: number) {
    return (initOf(fetchMock, call).headers ?? {}) as Record<string, string>;
  }

  function errorBody(code: string) {
    return { error: { code, message: 'refused' } };
  }

  it('resolves a signed-out lookup with no Authorization header (D-115)', async () => {
    mockAuth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    const fetchMock = answersInTurn([200, preview]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.resolveInvite({ token: TOKEN })).resolves.toEqual(preview);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.example.test/invites/resolve');
    expect(initOf(fetchMock, 0).method).toBe('POST');
    expect(headersOf(fetchMock, 0).Authorization).toBeUndefined();
  });

  it('sends the token in the body and never the path, which nginx logs (arch:invite)', async () => {
    mockAuth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    const fetchMock = answersInTurn([200, preview]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await api.resolveInvite({ token: TOKEN });
    expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain(TOKEN);
    expect(JSON.parse(initOf(fetchMock, 0).body as string)).toEqual({ token: TOKEN });
  });

  it('resolves a signed-in lookup with the access token, so the answer carries the membership', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    const fetchMock = answersInTurn([
      200,
      { ...preview, membership: { role: 'guest', status: 'pending' } },
    ]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    const answer = await api.resolveInvite({ code: 'AB3K7X' });
    expect(answer.membership).toEqual({ role: 'guest', status: 'pending' });
    expect(headersOf(fetchMock, 0).Authorization).toBe('Bearer token-1');
  });

  it('refreshes once and retries a signed-in lookup that answers 401', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    mockAuth.refreshSession.mockResolvedValue(signedIn('token-2'));
    const fetchMock = answersInTurn([401, errorBody('no_session')], [200, preview]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.resolveInvite({ token: TOKEN })).resolves.toEqual(preview);
    expect(headersOf(fetchMock, 1).Authorization).toBe('Bearer token-2');
  });

  it('never looks an invite up as signed out when a stored session cannot be refreshed offline', async () => {
    mockAuth.getSession.mockResolvedValue({
      data: { session: null },
      error: new AuthRetryableFetchError('Network request failed', 0),
    });
    const fetchMock = answersInTurn([200, preview]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.resolveInvite({ token: TOKEN })).rejects.toBeInstanceOf(api.ApiError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws not_found for a dead invite', async () => {
    mockAuth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    globalThis.fetch = answersInTurn([404, errorBody('not_found')]);
    const api = loadApi(BASE_URL);

    const error = await api.resolveInvite({ code: 'AB3K7X' }).catch((e: unknown) => e);
    expect((error as InstanceType<Api['ApiError']>).code).toBe('not_found');
  });

  it('refuses a preview that carries a cover with no cache key (root invariant 2)', async () => {
    mockAuth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    const cover = { url: 'https://r2.example.test/get?sig=1' };
    globalThis.fetch = answersInTurn([200, { ...preview, event: { ...preview.event, cover } }]);
    const api = loadApi(BASE_URL);

    await expect(api.resolveInvite({ token: TOKEN })).rejects.toBeInstanceOf(api.ApiError);
  });

  it('joins with the lookup in the body and accepts a 201 and a 200 alike', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    const joined = { membership: { role: 'guest', status: 'active' } };
    const fetchMock = answersInTurn([201, joined], [200, joined]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.joinEvent({ token: TOKEN })).resolves.toEqual(joined);
    await expect(api.joinEvent({ token: TOKEN })).resolves.toEqual(joined);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.example.test/invites/join');
    expect(initOf(fetchMock, 0).method).toBe('POST');
    expect(JSON.parse(initOf(fetchMock, 0).body as string)).toEqual({ token: TOKEN });
  });

  it.each([
    [403, 'blocked'],
    [404, 'not_found'],
    [422, 'event_full'],
  ])('carries a %i %s from a join to the screen', async (status, code) => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answersInTurn([status, errorBody(code)]);
    const api = loadApi(BASE_URL);

    const error = await api.joinEvent({ code: 'AB3K7X' }).catch((e: unknown) => e);
    expect((error as InstanceType<Api['ApiError']>).code).toBe(code);
    expect((error as InstanceType<Api['ApiError']>).status).toBe(status);
  });

  it('refuses a join answer that leaves the caller blocked, which a join never does', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answersInTurn([200, { membership: { role: 'guest', status: 'blocked' } }]);
    const api = loadApi(BASE_URL);

    await expect(api.joinEvent({ token: TOKEN })).rejects.toBeInstanceOf(api.ApiError);
  });

  it('cancels a join request with a bodyless DELETE on the event path', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    const fetchMock = answersInTurn([200, { membership: null }]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.cancelJoinRequest(EVENT_ID)).resolves.toEqual({ membership: null });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/events/${EVENT_ID}/join-request`,
    );
    expect(initOf(fetchMock, 0).method).toBe('DELETE');
    expect(initOf(fetchMock, 0).body).toBeUndefined();
    expect(headersOf(fetchMock, 0).Authorization).toBe('Bearer token-1');
  });

  it('hands back the active row when a cancel loses the race with an approve', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    const approved = { membership: { role: 'guest', status: 'active' } };
    globalThis.fetch = answersInTurn([200, approved]);
    const api = loadApi(BASE_URL);

    await expect(api.cancelJoinRequest(EVENT_ID)).resolves.toEqual(approved);
  });
});

describe('sub-event endpoints', () => {
  const EVENT_ID = '0b6f1c2a-3d4e-4f5a-8b9c-0d1e2f3a4b5c';
  const SUB_EVENT_ID = '2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a';
  const subEvent = {
    id: SUB_EVENT_ID,
    name: 'Nikkah',
    description: null,
    startsAt: '2026-10-03T13:00:00.000Z',
    endsAt: '2026-10-03T18:00:00.000Z',
    verificationRadiusM: 200,
    venue: {
      id: '3e4f5a6b-7c8d-4e9f-8a0b-1c2d3e4f5a6b',
      name: 'Pearl Continental',
      lat: 31.5546,
      lng: 74.3572,
    },
  };
  const schedule = { subEvents: [subEvent] };
  const addRequest = {
    requestId: 'e1f2a3b4-c5d6-4e7f-8a9b-0c1d2e3f4a5b',
    name: 'Walima',
    startsAt: '2026-10-04T13:00:00.000Z',
    endsAt: '2026-10-04T18:00:00.000Z',
    venue: { id: subEvent.venue.id },
    verificationRadiusM: 200,
  };

  function signedIn(accessToken: string): SessionResult {
    return { data: { session: { access_token: accessToken } }, error: null };
  }

  function answersInTurn(...answers: [number, unknown][]) {
    let call = 0;
    return jest.fn<typeof fetch>(() => {
      const [status, body] = answers[Math.min(call, answers.length - 1)]!;
      call += 1;
      return Promise.resolve({
        status,
        json: () => Promise.resolve(body),
      } as unknown as Response);
    });
  }

  function initOf(fetchMock: ReturnType<typeof answersInTurn>, call: number) {
    return fetchMock.mock.calls[call]?.[1] ?? {};
  }

  function errorBody(code: string) {
    return { error: { code, message: 'refused' } };
  }

  async function failure(promise: Promise<unknown>) {
    return (await promise.catch((e: unknown) => e)) as InstanceType<Api['ApiError']>;
  }

  it('GETs the schedule on the event path and returns it parsed', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    const fetchMock = answersInTurn([200, schedule]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.listSubEvents(EVENT_ID)).resolves.toEqual(schedule);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/events/${EVENT_ID}/sub-events`,
    );
    expect(initOf(fetchMock, 0).method).toBe('GET');
  });

  it('refuses a schedule with no sub-event, which no event has (D-88)', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answersInTurn([200, { subEvents: [] }]);
    const api = loadApi(BASE_URL);

    await expect(api.listSubEvents(EVENT_ID)).rejects.toBeInstanceOf(api.ApiError);
  });

  it('throws not_member for a removed member, so the shell can show the lost state', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answersInTurn([403, errorBody('not_member')]);
    const api = loadApi(BASE_URL);

    const error = await failure(api.listSubEvents(EVENT_ID));
    expect(error.status).toBe(403);
    expect(error.code).toBe('not_member');
  });

  it('POSTs an add with its requestId and accepts a 201 and a 200 alike', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    const fetchMock = answersInTurn([201, schedule], [200, schedule]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.addSubEvent(EVENT_ID, addRequest)).resolves.toEqual(schedule);
    await expect(api.addSubEvent(EVENT_ID, addRequest)).resolves.toEqual(schedule);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/events/${EVENT_ID}/sub-events`,
    );
    expect(initOf(fetchMock, 0).method).toBe('POST');
    expect(JSON.parse(initOf(fetchMock, 0).body as string)).toEqual(addRequest);
  });

  it('throws too_many_sub_events for a 16th', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answersInTurn([422, errorBody('too_many_sub_events')]);
    const api = loadApi(BASE_URL);

    expect((await failure(api.addSubEvent(EVENT_ID, addRequest))).code).toBe('too_many_sub_events');
  });

  it('PATCHes only the fields given, on the sub-event path', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    const fetchMock = answersInTurn([200, schedule]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.updateSubEvent(SUB_EVENT_ID, { name: 'Baraat' })).resolves.toEqual(schedule);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/sub-events/${SUB_EVENT_ID}`,
    );
    expect(initOf(fetchMock, 0).method).toBe('PATCH');
    expect(JSON.parse(initOf(fetchMock, 0).body as string)).toEqual({ name: 'Baraat' });
  });

  it('throws wrong_role when a Guest tries to edit, so the app refetches the role (D-118)', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answersInTurn([403, errorBody('wrong_role')]);
    const api = loadApi(BASE_URL);

    const error = await failure(api.updateSubEvent(SUB_EVENT_ID, { name: 'Baraat' }));
    expect(error.status).toBe(403);
    expect(error.code).toBe('wrong_role');
  });

  it('throws event_too_long for a Delay that stretches the event past 14 days', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answersInTurn([422, errorBody('event_too_long')]);
    const api = loadApi(BASE_URL);

    const body = { startsAt: subEvent.startsAt, endsAt: '2026-10-20T18:00:00.000Z' };
    expect((await failure(api.updateSubEvent(SUB_EVENT_ID, body))).code).toBe('event_too_long');
  });

  it('deletes with a bodyless DELETE on the sub-event path', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    const fetchMock = answersInTurn([200, schedule]);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.deleteSubEvent(SUB_EVENT_ID)).resolves.toEqual(schedule);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/sub-events/${SUB_EVENT_ID}`,
    );
    expect(initOf(fetchMock, 0).method).toBe('DELETE');
    expect(initOf(fetchMock, 0).body).toBeUndefined();
  });

  it('throws last_sub_event for the last one, never reading a schedule out of it', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answersInTurn([409, errorBody('last_sub_event')]);
    const api = loadApi(BASE_URL);

    const error = await failure(api.deleteSubEvent(SUB_EVENT_ID));
    expect(error.status).toBe(409);
    expect(error.code).toBe('last_sub_event');
  });
});

describe('event settings endpoints', () => {
  const EVENT_ID = '0b6f1c2a-3d4e-4f5a-8b9c-0d1e2f3a4b5c';
  const settings = {
    name: 'Him & Her',
    description: null,
    approvalMode: 'manual',
    cover: null,
    pendingCount: 3,
    pendingPhotographers: ['Sara Ahmed'],
  };

  function signedIn(accessToken: string): SessionResult {
    return { data: { session: { access_token: accessToken } }, error: null };
  }

  function initOf(fetchMock: ReturnType<typeof answers>, call: number) {
    return fetchMock.mock.calls[call]?.[1] ?? {};
  }

  function errorBody(code: string) {
    return { error: { code, message: 'refused' } };
  }

  async function failure(promise: Promise<unknown>) {
    return (await promise.catch((e: unknown) => e)) as InstanceType<Api['ApiError']>;
  }

  it('GETs the settings on the event path and returns them parsed', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    const fetchMock = answers(200, { settings });
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.getEventSettings(EVENT_ID)).resolves.toEqual({ settings });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/events/${EVENT_ID}/settings`,
    );
    expect(initOf(fetchMock, 0).method).toBe('GET');
  });

  // EventSettings refuses more pending Photographers than pending requests.
  it('refuses settings that name more Photographers than are pending', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answers(200, { settings: { ...settings, pendingCount: 0 } });
    const api = loadApi(BASE_URL);

    await expect(api.getEventSettings(EVENT_ID)).rejects.toBeInstanceOf(api.ApiError);
  });

  it('throws wrong_role for a Guest or a Photographer, so the app refetches the role', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answers(403, errorBody('wrong_role'));
    const api = loadApi(BASE_URL);

    const error = await failure(api.getEventSettings(EVENT_ID));
    expect(error.status).toBe(403);
    expect(error.code).toBe('wrong_role');
  });

  it('PATCHes only the fields given and returns the settings and how many were let in', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    const answer = {
      settings: { ...settings, approvalMode: 'auto', pendingCount: 0, pendingPhotographers: [] },
      admitted: 3,
    };
    const fetchMock = answers(200, answer);
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);

    await expect(api.updateEventSettings(EVENT_ID, { approvalMode: 'auto' })).resolves.toEqual(
      answer,
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/events/${EVENT_ID}/settings`,
    );
    expect(initOf(fetchMock, 0).method).toBe('PATCH');
    expect(JSON.parse(initOf(fetchMock, 0).body as string)).toEqual({ approvalMode: 'auto' });
  });

  it('throws not_found for a deleted event, never reading settings out of it', async () => {
    mockAuth.getSession.mockResolvedValue(signedIn('token-1'));
    globalThis.fetch = answers(404, errorBody('not_found'));
    const api = loadApi(BASE_URL);

    const error = await failure(api.updateEventSettings(EVENT_ID, { name: 'Ayesha' }));
    expect(error.status).toBe(404);
    expect(error.code).toBe('not_found');
  });
});

describe('My Media publish status', () => {
  const eventId = '0b6f1c2a-3d4e-4f5a-8b9c-0d1e2f3a4b5c';
  const mediaId = '7c8d9e0f-1a2b-4c3d-9e4f-5a6b7c8d9e0f';
  it('POSTs only the requested ids and validates the status envelope', async () => {
    mockAuth.getSession.mockResolvedValue({
      data: { session: { access_token: 'token' } },
      error: null,
    });
    const fetchMock = answers(200, { statuses: [{ mediaId, status: 'published' }] });
    globalThis.fetch = fetchMock;
    const api = loadApi(BASE_URL);
    await expect(api.getMediaStatus(eventId, { mediaIds: [mediaId] })).resolves.toEqual({
      statuses: [{ mediaId, status: 'published' }],
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/events/${eventId}/media/status`,
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual({
      mediaIds: [mediaId],
    });
  });
  it('refuses a malformed status response', async () => {
    mockAuth.getSession.mockResolvedValue({
      data: { session: { access_token: 'token' } },
      error: null,
    });
    globalThis.fetch = answers(200, { statuses: [{ mediaId, status: 'ready' }] });
    const api = loadApi(BASE_URL);
    await expect(api.getMediaStatus(eventId, { mediaIds: [mediaId] })).rejects.toBeInstanceOf(
      api.ApiError,
    );
  });
});

describe('upload pre-flight and completion (D-146)', () => {
  const eventId = '0b6f1c2a-3d4e-4f5a-8b9c-0d1e2f3a4b5c';
  const mediaId = '7c8d9e0f-1a2b-4c3d-9e4f-5a6b7c8d9e0f';
  const subEventId = '11111111-1111-4111-8111-111111111111';
  const body = { contentHash: 'a'.repeat(64), subEventId, capturedAt: '2026-10-04T10:15:30.000Z' };
  const upload = {
    mediaId,
    photoUploadUrl: 'https://account.r2.cloudflarestorage.com/photo?X-Amz-Signature=1',
    thumbnailUploadUrl: 'https://account.r2.cloudflarestorage.com/thumb?X-Amz-Signature=2',
  };
  function signInAs(id: string, token = 'token') {
    mockAuth.getSession.mockResolvedValue({
      data: { session: { access_token: token, user: { id } } } as SessionResult['data'],
      error: null,
    });
  }

  it.each([201, 200])('POSTs the pre-flight as JSON and accepts %s', async (status) => {
    signInAs('A');
    const fetched = answers(status, upload);
    globalThis.fetch = fetched;
    await expect(loadApi(BASE_URL).preflightUpload('A', eventId, body)).resolves.toEqual(upload);
    expect(fetched.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/events/${eventId}/media/preflight`,
    );
    expect(fetched.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(JSON.parse(fetched.mock.calls[0]?.[1]?.body as string)).toEqual(body);
  });

  it('POSTs completion with no body', async () => {
    signInAs('A');
    const fetched = answers(200, { status: 'completed' });
    globalThis.fetch = fetched;
    await expect(loadApi(BASE_URL).completeUpload('A', mediaId)).resolves.toEqual({
      status: 'completed',
    });
    expect(fetched.mock.calls[0]?.[0]).toBe(`https://api.example.test/media/${mediaId}/complete`);
    expect(fetched.mock.calls[0]?.[1]?.body).toBeUndefined();
  });

  it('refuses to send a queued photo under another account’s session', async () => {
    signInAs('B');
    const fetched = answers(201, upload);
    globalThis.fetch = fetched;
    const api = loadApi(BASE_URL);
    await expect(api.preflightUpload('A', eventId, body)).rejects.toBeInstanceOf(
      api.AccountChangedError,
    );
    await expect(api.completeUpload('A', mediaId)).rejects.toBeInstanceOf(api.AccountChangedError);
    expect(fetched).not.toHaveBeenCalled();
  });

  it('refuses the retry after a 401 when the refreshed session is another account', async () => {
    signInAs('A');
    mockAuth.refreshSession.mockResolvedValue({
      data: { session: { access_token: 'fresh', user: { id: 'B' } } } as SessionResult['data'],
      error: null,
    });
    const fetched = answers(401, { error: { code: 'no_session', message: 'expired' } });
    globalThis.fetch = fetched;
    const api = loadApi(BASE_URL);
    await expect(api.preflightUpload('A', eventId, body)).rejects.toBeInstanceOf(
      api.AccountChangedError,
    );
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it('passes on the refusal code for the queue to act on', async () => {
    signInAs('A');
    globalThis.fetch = answers(409, { error: { code: 'album_closed', message: 'closed' } });
    await expect(loadApi(BASE_URL).preflightUpload('A', eventId, body)).rejects.toMatchObject({
      status: 409,
      code: 'album_closed',
    });
  });

  // The runner aborts its attempt when the account changes or native protection ends. An abort
  // that lands while the token lookup or refresh is pending must still send nothing (D-158).
  describe('a cancelled upload request sends nothing', () => {
    function pending<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    }
    const session = (id: string, token: string) =>
      ({
        data: { session: { access_token: token, user: { id } } } as SessionResult['data'],
        error: null,
      }) as SessionResult;

    it('refuses an already-aborted pre-flight or completion before any request', async () => {
      signInAs('A');
      const fetched = answers(201, upload);
      globalThis.fetch = fetched;
      const api = loadApi(BASE_URL);
      const controller = new AbortController();
      controller.abort();
      const preflight = await api
        .preflightUpload('A', eventId, body, controller.signal)
        .catch((e: unknown) => e);
      const complete = await api.completeUpload('A', mediaId, controller.signal).catch((e) => e);
      expect((preflight as Error).name).toBe('AbortError');
      expect((complete as Error).name).toBe('AbortError');
      expect(preflight).not.toBeInstanceOf(api.ApiError);
      expect(fetched).not.toHaveBeenCalled();
    });

    it.each(['preflight', 'complete'] as const)(
      'sends no %s when the abort lands during the token lookup',
      async (call) => {
        const lookup = pending<SessionResult>();
        mockAuth.getSession.mockReturnValue(lookup.promise);
        const fetched = answers(call === 'preflight' ? 201 : 200, upload);
        globalThis.fetch = fetched;
        const api = loadApi(BASE_URL);
        const controller = new AbortController();
        const result = (
          call === 'preflight'
            ? api.preflightUpload('A', eventId, body, controller.signal)
            : api.completeUpload('A', mediaId, controller.signal)
        ).catch((e: unknown) => e);
        controller.abort();
        lookup.resolve(session('A', 'token'));
        expect(((await result) as Error).name).toBe('AbortError');
        expect(fetched).not.toHaveBeenCalled();
      },
    );

    it('never resends after a 401 when the abort lands during the refresh', async () => {
      signInAs('A');
      const refresh = pending<SessionResult>();
      mockAuth.refreshSession.mockReturnValue(refresh.promise);
      const fetched = answers(401, { error: { code: 'no_session', message: 'expired' } });
      globalThis.fetch = fetched;
      const api = loadApi(BASE_URL);
      const controller = new AbortController();
      const result = api
        .preflightUpload('A', eventId, body, controller.signal)
        .catch((e: unknown) => e);
      await until(() => mockAuth.refreshSession.mock.calls.length > 0);
      controller.abort();
      refresh.resolve(session('A', 'fresh'));
      expect(((await result) as Error).name).toBe('AbortError');
      expect(fetched).toHaveBeenCalledTimes(1);
    });

    it('neither refreshes nor resends when the abort lands with the 401 answer', async () => {
      signInAs('A');
      const controller = new AbortController();
      const fetched = jest.fn<typeof fetch>(() => {
        controller.abort();
        return Promise.resolve({
          status: 401,
          json: () => Promise.resolve({ error: { code: 'no_session', message: 'expired' } }),
        } as unknown as Response);
      });
      globalThis.fetch = fetched;
      const result = await loadApi(BASE_URL)
        .completeUpload('A', mediaId, controller.signal)
        .catch((e: unknown) => e);
      expect((result as Error).name).toBe('AbortError');
      expect(mockAuth.refreshSession).not.toHaveBeenCalled();
      expect(fetched).toHaveBeenCalledTimes(1);
    });
  });
});

async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('The condition never held');
}

describe('GET /events/{eventId}/media', () => {
  const eventId = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d';
  const subEventId = '11111111-1111-4111-8111-111111111111';
  const uploaderId = '22222222-2222-4222-8222-222222222222';
  const mediaId = '33333333-3333-4333-8333-333333333333';

  function signIn() {
    mockAuth.getSession.mockResolvedValue({
      data: { session: { access_token: 'token' } },
      error: null,
    });
  }

  it('GETs the album with query parameters and returns parsed response', async () => {
    signIn();
    const albumData = {
      media: [
        {
          id: mediaId,
          subEventId,
          capturedAt: new Date().toISOString(),
          uploaderUserId: uploaderId,
          uploaderName: 'Amina Khan',
          uploaderRole: 'guest',
          width: 1200,
          height: 800,
          variantVersion: 1,
        },
      ],
      sectionCounts: [{ subEventId, count: 1 }],
      nextCursor: 'next-cursor-token',
      changeNumber: 41,
    };
    const fetched = answers(200, albumData);
    globalThis.fetch = fetched;

    const result = await loadApi(BASE_URL).listAlbum(eventId, {
      subEventId,
      uploaderId,
      cursor: 'cursor-token',
    });

    expect(result).toEqual(albumData);
    const url = fetched.mock.calls[0]?.[0] as string;
    expect(url).toContain(`/events/${eventId}/media`);
    expect(url).toContain(`subEventId=${subEventId}`);
    expect(url).toContain(`uploaderId=${uploaderId}`);
    expect(url).toContain(`cursor=cursor-token`);
  });

  it('GETs the change feed from a number, and without one for the number alone', async () => {
    signIn();
    const body = { changeNumber: 42, reset: false, changed: [], removed: [], sectionCounts: null };
    const fetched = answers(200, body);
    globalThis.fetch = fetched;
    const api = loadApi(BASE_URL);
    expect(await api.listChanges(eventId, 0)).toEqual(body);
    expect(fetched.mock.calls[0]?.[0]).toEqual(
      expect.stringMatching(/[^/]\/events\/[^/]+\/changes\?since=0$/),
    );
    await api.listChanges(eventId);
    expect(fetched.mock.calls[1]?.[0]).toEqual(
      expect.stringMatching(/[^/]\/events\/[^/]+\/changes$/),
    );
  });

  it('throws ApiError with wrong_role on Photographer refusal', async () => {
    signIn();
    globalThis.fetch = answers(403, {
      error: { code: 'wrong_role', message: 'Photographers cannot view the shared album' },
    });

    await expect(loadApi(BASE_URL).listAlbum(eventId)).rejects.toMatchObject({
      status: 403,
      code: 'wrong_role',
    });
  });

  it('throws ApiError with not_member on non-member access', async () => {
    signIn();
    globalThis.fetch = answers(403, {
      error: { code: 'not_member', message: 'Not an active member' },
    });

    await expect(loadApi(BASE_URL).listAlbum(eventId)).rejects.toMatchObject({
      status: 403,
      code: 'not_member',
    });
  });
});

describe('POST /events/{eventId}/media/images', () => {
  const eventId = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d';
  const mediaId = '33333333-3333-4333-8333-333333333333';

  function signIn() {
    mockAuth.getSession.mockResolvedValue({
      data: { session: { access_token: 'token' } },
      error: null,
    });
  }

  it('POSTs image request and returns presigned URLs and cache keys', async () => {
    signIn();
    const imagesData = {
      images: {
        [mediaId]: {
          url: 'https://r2.example.com/signed.webp',
          cacheKey: `${mediaId}/public_thumb_v1.webp#v1`,
          isOwnVariant: false,
          thumbhash: null,
        },
      },
    };
    const fetched = answers(200, imagesData);
    globalThis.fetch = fetched;

    const result = await loadApi(BASE_URL).getMediaImages(eventId, {
      mediaIds: [mediaId],
      size: 'thumbnail',
    });

    expect(result).toEqual(imagesData);
    expect(fetched.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/events/${eventId}/media/images`,
    );
    expect(JSON.parse(fetched.mock.calls[0]?.[1]?.body as string)).toEqual({
      mediaIds: [mediaId],
      size: 'thumbnail',
    });
  });

  it('throws ApiError on 400 invalid_request', async () => {
    signIn();
    globalThis.fetch = answers(400, {
      error: { code: 'invalid_request', message: 'Too many ids' },
    });

    await expect(
      loadApi(BASE_URL).getMediaImages(eventId, { mediaIds: [mediaId], size: 'thumbnail' }),
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
  });
});

describe('GET /events/{eventId}/media/uploaders', () => {
  const eventId = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d';
  const userId = '22222222-2222-4222-8222-222222222222';

  function signIn() {
    mockAuth.getSession.mockResolvedValue({
      data: { session: { access_token: 'token' } },
      error: null,
    });
  }

  it('GETs uploaders list', async () => {
    signIn();
    const uploadersData = {
      uploaders: [
        {
          userId,
          fullName: 'Sana Iqbal',
          role: 'guest',
          photoCount: 88,
          avatar: null,
        },
      ],
    };
    const fetched = answers(200, uploadersData);
    globalThis.fetch = fetched;

    const result = await loadApi(BASE_URL).listUploaders(eventId);
    expect(result).toEqual(uploadersData);
    expect(fetched.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/events/${eventId}/media/uploaders`,
    );
  });

  it('throws ApiError on wrong_role', async () => {
    signIn();
    globalThis.fetch = answers(403, {
      error: { code: 'wrong_role', message: 'Photographer cannot list uploaders' },
    });

    await expect(loadApi(BASE_URL).listUploaders(eventId)).rejects.toMatchObject({
      status: 403,
      code: 'wrong_role',
    });
  });
});

describe('album and consent endpoints (D-161)', () => {
  const eventId = '11111111-1111-4111-8111-111111111111';
  function signIn(id = 'A') {
    mockAuth.getSession.mockResolvedValue({
      data: { session: { access_token: 'token', user: { id } } } as SessionResult['data'],
      error: null,
    });
  }

  it('reads the album status for the Admin', async () => {
    signIn();
    const status = { albumOpen: false, uploadCount: 12, photographersWithoutUploads: ['Ali Raza'] };
    const fetched = answers(200, status);
    globalThis.fetch = fetched;
    await expect(loadApi(BASE_URL).getAlbumStatus(eventId)).resolves.toEqual(status);
    expect(fetched.mock.calls[0]?.[0]).toBe(`https://api.example.test/events/${eventId}/album`);
    expect(fetched.mock.calls[0]?.[1]?.method).toBe('GET');
  });

  it('sets the album state with a PUT and returns the state set', async () => {
    signIn();
    const fetched = answers(200, { albumOpen: true });
    globalThis.fetch = fetched;
    await expect(loadApi(BASE_URL).setAlbum(eventId, { open: true })).resolves.toEqual({
      albumOpen: true,
    });
    expect(fetched.mock.calls[0]?.[1]?.method).toBe('PUT');
    expect(fetched.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ open: true }));
  });

  it.each<[number, string]>([
    [403, 'wrong_role'],
    [403, 'not_member'],
    [404, 'not_found'],
  ])('keeps a %i %s from either album call, with no retry', async (status, code) => {
    signIn();
    const fetched = answers(status, { error: { code, message: 'refused' } });
    globalThis.fetch = fetched;
    const api = loadApi(BASE_URL);
    await expect(api.getAlbumStatus(eventId)).rejects.toMatchObject({ status, code });
    await expect(api.setAlbum(eventId, { open: false })).rejects.toMatchObject({ status, code });
    expect(fetched).toHaveBeenCalledTimes(2);
  });

  it('records consent for the account the screen showed, on a 201 or a 200', async () => {
    signIn('A');
    const api = loadApi(BASE_URL);
    for (const status of [201, 200]) {
      const fetched = answers(status, { policyVersion: 1 });
      globalThis.fetch = fetched;
      await expect(api.acceptConsent('A', { policyVersion: 1 })).resolves.toEqual({
        policyVersion: 1,
      });
      expect(fetched.mock.calls[0]?.[0]).toBe('https://api.example.test/profiles/me/consent');
      expect(fetched.mock.calls[0]?.[1]?.method).toBe('POST');
      expect(fetched.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ policyVersion: 1 }));
    }
  });

  it('never records consent under another account', async () => {
    signIn('B');
    const fetched = answers(201, { policyVersion: 1 });
    globalThis.fetch = fetched;
    const api = loadApi(BASE_URL);
    await expect(api.acceptConsent('A', { policyVersion: 1 })).rejects.toBeInstanceOf(
      api.AccountChangedError,
    );
    expect(fetched).not.toHaveBeenCalled();
  });

  it('sends no album or consent request without a session', async () => {
    mockAuth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    const api = loadApi(BASE_URL);
    const fetched = answers(200, {});
    globalThis.fetch = fetched;
    await expect(api.getAlbumStatus(eventId)).rejects.toMatchObject({
      status: 401,
      code: 'no_session',
    });
    await expect(api.setAlbum(eventId, { open: false })).rejects.toMatchObject({
      status: 401,
      code: 'no_session',
    });
    await expect(api.acceptConsent('A', { policyVersion: 1 })).rejects.toMatchObject({
      status: 401,
      code: 'no_session',
    });
    expect(fetched).not.toHaveBeenCalled();
  });

  it('keeps the 400 an old version gets', async () => {
    signIn();
    globalThis.fetch = answers(400, { error: { code: 'invalid_request', message: 'version' } });
    await expect(loadApi(BASE_URL).acceptConsent('A', { policyVersion: 1 })).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
  });
});

// A 500 cannot say that Supabase is down, so the app asks GET /health after one, and after a
// Supabase Auth 5xx (hb §5.3, D-161).
describe('the Supabase Unavailable check', () => {
  const eventId = '11111111-1111-4111-8111-111111111111';
  type ServiceModule = typeof import('@/stores/service');
  type AuthModule = typeof import('@/stores/auth');

  let changeAccount: (id: string) => void;
  function load(signedIn = true) {
    process.env.EXPO_PUBLIC_API_URL = BASE_URL;
    let api: Api | undefined;
    let service: ServiceModule | undefined;
    let auth: AuthModule | undefined;
    jest.isolateModules(() => {
      api = jest.requireActual<Api>('@/lib/api');
      service = jest.requireActual<ServiceModule>('@/stores/service');
      auth = jest.requireActual<AuthModule>('@/stores/auth');
    });
    auth!.useAuthStore.setState(
      signedIn ? { status: 'signedIn', userId: 'A' } : { status: 'signedOut', userId: null },
    );
    changeAccount = (id) => auth!.useAuthStore.setState({ status: 'signedIn', userId: id });
    return { api: api!, unavailable: () => service!.useServiceStore.getState().unavailable };
  }
  function signIn() {
    mockAuth.getSession.mockResolvedValue({
      data: { session: { access_token: 'token', user: { id: 'A' } } } as SessionResult['data'],
      error: null,
    });
  }
  // The API's answer for every path but /health, and the health check's own.
  function server(status: number, health: [number, 'ok' | 'error'] | 'unreachable') {
    return jest.fn<typeof fetch>((input) => {
      if (String(input).endsWith('/health')) {
        if (health === 'unreachable') return Promise.reject(new TypeError('Network failed'));
        const [code, database] = health;
        return Promise.resolve({
          status: code,
          json: () => Promise.resolve(healthBody(database === 'ok' ? 'ok' : 'degraded', database)),
        } as unknown as Response);
      }
      return Promise.resolve({
        status,
        json: () => Promise.resolve({ error: { code: 'internal_error', message: 'x' } }),
      } as unknown as Response);
    });
  }
  const healthCalls = (fetched: ReturnType<typeof server>) =>
    fetched.mock.calls.filter(([input]) => String(input).endsWith('/health')).length;
  async function settle() {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it('shows it when a 500 is followed by a 503 with database: error', async () => {
    signIn();
    const { api, unavailable } = load();
    const fetched = server(500, [503, 'error']);
    globalThis.fetch = fetched;
    await expect(api.getEvent(eventId)).rejects.toMatchObject({ status: 500 });
    await settle();
    expect(healthCalls(fetched)).toBe(1);
    expect(unavailable()).toBe(true);
  });

  it('leaves the failure to the screen when /health answers 200', async () => {
    signIn();
    const { api, unavailable } = load();
    const fetched = server(500, [200, 'ok']);
    globalThis.fetch = fetched;
    await expect(api.getEvent(eventId)).rejects.toMatchObject({ status: 500 });
    await settle();
    expect(healthCalls(fetched)).toBe(1);
    expect(unavailable()).toBe(false);
  });

  it('leaves it off when /health cannot be reached', async () => {
    signIn();
    const { api, unavailable } = load();
    globalThis.fetch = server(500, 'unreachable');
    await expect(api.getEvent(eventId)).rejects.toMatchObject({ status: 500 });
    await settle();
    expect(unavailable()).toBe(false);
  });

  it('asks nothing after a refusal or a 502, and nothing while signed out', async () => {
    signIn();
    const { api, unavailable } = load();
    const refused = server(403, [503, 'error']);
    globalThis.fetch = refused;
    await expect(api.getEvent(eventId)).rejects.toMatchObject({ status: 403 });
    const gateway = server(502, [503, 'error']);
    globalThis.fetch = gateway;
    await expect(api.getEvent(eventId)).rejects.toMatchObject({ status: 502 });
    mockAuth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    const signedOut = load(false);
    const anonymous = server(500, [503, 'error']);
    globalThis.fetch = anonymous;
    await expect(signedOut.api.resolveInvite({ code: 'K7Q2XP' })).rejects.toMatchObject({
      status: 500,
    });
    await settle();
    expect(healthCalls(refused) + healthCalls(gateway) + healthCalls(anonymous)).toBe(0);
    expect(unavailable()).toBe(false);
    expect(signedOut.unavailable()).toBe(false);
  });

  it('checks once while a check is in flight', async () => {
    signIn();
    const { api } = load();
    const fetched = server(500, [200, 'ok']);
    globalThis.fetch = fetched;
    await Promise.allSettled([api.getEvent(eventId), api.getEvent(eventId), api.listEvents()]);
    await settle();
    expect(healthCalls(fetched)).toBe(1);
  });

  it.each([
    ['a 500 from the refresh', new AuthApiError('Internal error', 500, undefined)],
    ['a 503 from the refresh', new AuthRetryableFetchError('Service unavailable', 503)],
  ])('shows it after %s of Supabase Auth', async (_name, error) => {
    mockAuth.getSession.mockResolvedValue({ data: { session: null }, error });
    const { api, unavailable } = load();
    const fetched = server(200, [503, 'error']);
    globalThis.fetch = fetched;
    await expect(api.getEvent(eventId)).rejects.toBeInstanceOf(api.ApiError);
    await settle();
    expect(healthCalls(fetched)).toBe(1);
    expect(unavailable()).toBe(true);
  });

  it('asks nothing after an Auth network failure, which is not a 5xx', async () => {
    mockAuth.getSession.mockResolvedValue({
      data: { session: null },
      error: new AuthRetryableFetchError('Failed to fetch', 0),
    });
    const { api } = load();
    const fetched = server(200, [503, 'error']);
    globalThis.fetch = fetched;
    await expect(api.getEvent(eventId)).rejects.toBeInstanceOf(api.ApiError);
    await settle();
    expect(healthCalls(fetched)).toBe(0);
  });

  it('ignores a health answer after the account changes', async () => {
    signIn();
    const { api, unavailable } = load();
    let finish!: (response: Response) => void;
    const fetched = server(500, [503, 'error']);
    globalThis.fetch = jest.fn<typeof fetch>((input, init) =>
      String(input).endsWith('/health')
        ? new Promise<Response>((resolve) => {
            finish = resolve;
          })
        : fetched(input, init),
    );
    await api.getEvent(eventId).catch(() => undefined);
    // The health check started under A; B must not inherit its result.
    // load() isolates the module graph, so access that same store through the returned setter.
    changeAccount('B');
    finish({ status: 503, json: async () => healthBody('degraded', 'error') } as Response);
    await settle();
    expect(unavailable()).toBe(false);
  });

  it('checks Auth 5xx on the invite path without treating it as signed out', async () => {
    mockAuth.getSession.mockResolvedValue({
      data: { session: null },
      error: new AuthApiError('Internal error', 500, undefined),
    });
    const { api, unavailable } = load();
    globalThis.fetch = server(200, [503, 'error']);
    await expect(api.resolveInvite({ code: 'K7Q2XP' })).rejects.toMatchObject({
      status: undefined,
    });
    await settle();
    expect(unavailable()).toBe(true);
  });

  it('does not show Unavailable for a 200 carrying database: error', async () => {
    signIn();
    const { api, unavailable } = load();
    globalThis.fetch = server(500, [200, 'error']);
    await api.getEvent(eventId).catch(() => undefined);
    await settle();
    expect(unavailable()).toBe(false);
  });

  it('Try Again clears it only when the database answers', async () => {
    signIn();
    const { api, unavailable } = load();
    globalThis.fetch = server(500, [503, 'error']);
    await api.getEvent(eventId).catch(() => undefined);
    await settle();
    expect(unavailable()).toBe(true);
    await expect(api.recheckService()).resolves.toBe('down');
    expect(unavailable()).toBe(true);
    globalThis.fetch = server(200, 'unreachable');
    await expect(api.recheckService()).rejects.toBeInstanceOf(api.ApiError);
    expect(unavailable()).toBe(true);
    globalThis.fetch = server(200, [200, 'ok']);
    await expect(api.recheckService()).resolves.toBe('up');
    expect(unavailable()).toBe(false);
  });
});

describe('Blur region endpoints (S-19)', () => {
  const mediaId = '33333333-3333-4333-8333-333333333333';
  const regionId = '44444444-4444-4444-8444-444444444444';
  const list = {
    regions: [
      {
        id: regionId,
        x: 0.1,
        y: 0.2,
        width: 0.3,
        height: 0.4,
        drawnBy: { userId: '55555555-5555-4555-8555-555555555555', fullName: 'Sana Iqbal' },
        createdAt: '2026-11-20T10:00:00.000Z',
      },
    ],
  };
  function signIn() {
    mockAuth.getSession.mockResolvedValue({
      data: { session: { access_token: 'token' } },
      error: null,
    });
  }

  it.each([201, 200])('POST takes %i, a new region or a resend of the same id', async (status) => {
    signIn();
    const fetched = answers(status, list);
    globalThis.fetch = fetched;
    const body = { id: regionId, x: 0.1, y: 0.2, width: 0.3, height: 0.4 };
    await expect(loadApi(BASE_URL).addBlurRegion(mediaId, body)).resolves.toEqual(list);
    expect(fetched.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/media/${mediaId}/blur-regions`,
    );
    expect(fetched.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(JSON.parse(fetched.mock.calls[0]?.[1]?.body as string)).toEqual(body);
  });

  it('GET reads the list for the photo', async () => {
    signIn();
    const fetched = answers(200, list);
    globalThis.fetch = fetched;
    await expect(loadApi(BASE_URL).listBlurRegions(mediaId)).resolves.toEqual(list);
    expect(fetched.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/media/${mediaId}/blur-regions`,
    );
  });

  it('DELETE answers the list after the delete', async () => {
    signIn();
    const fetched = answers(200, { regions: [] });
    globalThis.fetch = fetched;
    await expect(loadApi(BASE_URL).removeBlurRegion(regionId)).resolves.toEqual({ regions: [] });
    expect(fetched.mock.calls[0]?.[0]).toBe(`https://api.example.test/blur-regions/${regionId}`);
    expect(fetched.mock.calls[0]?.[1]?.method).toBe('DELETE');
  });

  it.each<[number, string]>([
    [403, 'not_drawer'],
    [403, 'not_member'],
    [403, 'wrong_role'],
    [404, 'not_found'],
  ])('DELETE keeps %i %s for the screen to decide', async (status, code) => {
    signIn();
    globalThis.fetch = answers(status, { error: { code, message: 'refused' } });
    await expect(loadApi(BASE_URL).removeBlurRegion(regionId)).rejects.toMatchObject({
      status,
      code,
    });
  });

  it('POST keeps 409 duplicate', async () => {
    signIn();
    globalThis.fetch = answers(409, { error: { code: 'duplicate', message: 'taken' } });
    await expect(
      loadApi(BASE_URL).addBlurRegion(mediaId, { id: regionId, x: 0, y: 0, width: 1, height: 1 }),
    ).rejects.toMatchObject({ status: 409, code: 'duplicate' });
  });
});

describe('Settings & Do Not Publish endpoints (S-29)', () => {
  const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const eventId = '11111111-1111-4111-8111-111111111111';

  function signInAs(userId = owner) {
    mockAuth.getSession.mockResolvedValue({
      data: { session: { access_token: 'token', user: { id: userId } } } as SessionResult['data'],
      error: null,
    });
  }

  it('updateMyProfile sends PATCH /profiles/me for the owning account', async () => {
    signInAs();
    const fetched = answers(200, { notifyApproval: false, notifyAlbum: true });
    globalThis.fetch = fetched;
    const api = loadApi(BASE_URL);
    await expect(api.updateMyProfile(owner, { notifyApproval: false })).resolves.toEqual({
      notifyApproval: false,
      notifyAlbum: true,
    });
    expect(fetched.mock.calls[0]?.[0]).toBe('https://api.example.test/profiles/me');
    expect(fetched.mock.calls[0]?.[1]?.method).toBe('PATCH');
    expect(JSON.parse(fetched.mock.calls[0]?.[1]?.body as string)).toEqual({
      notifyApproval: false,
    });
  });

  it('updateMyProfile refuses another account before sending', async () => {
    signInAs(other);
    const fetched = answers(200, { notifyApproval: false, notifyAlbum: true });
    globalThis.fetch = fetched;
    const api = loadApi(BASE_URL);
    await expect(api.updateMyProfile(owner, { notifyAlbum: false })).rejects.toBeInstanceOf(
      api.AccountChangedError,
    );
    expect(fetched).not.toHaveBeenCalled();
  });

  it.each<[number, string]>([
    [400, 'invalid_request'],
    [401, 'no_session'],
  ])('updateMyProfile preserves %i %s', async (status, code) => {
    signInAs();
    mockAuth.refreshSession.mockResolvedValue({
      data: { session: { access_token: 'token-2', user: { id: owner } } } as SessionResult['data'],
      error: null,
    });
    globalThis.fetch = answers(status, { error: { code, message: 'refused' } });
    await expect(
      loadApi(BASE_URL).updateMyProfile(owner, { notifyApproval: true }),
    ).rejects.toMatchObject({ status, code });
  });

  it('activateDoNotPublish sends bodyless POST /events/{eventId}/do-not-publish', async () => {
    signInAs();
    const dnpActivatedAt = '2026-11-29T12:00:00.000Z';
    const fetched = answers(200, { dnpActivatedAt });
    globalThis.fetch = fetched;
    const api = loadApi(BASE_URL);
    await expect(api.activateDoNotPublish(owner, eventId)).resolves.toEqual({ dnpActivatedAt });
    expect(fetched.mock.calls[0]?.[0]).toBe(
      `https://api.example.test/events/${eventId}/do-not-publish`,
    );
    expect(fetched.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(fetched.mock.calls[0]?.[1]?.body).toBeUndefined();
  });

  it('activateDoNotPublish refuses another account before sending', async () => {
    signInAs(other);
    const fetched = answers(200, { dnpActivatedAt: '2026-11-29T12:00:00.000Z' });
    globalThis.fetch = fetched;
    const api = loadApi(BASE_URL);
    await expect(api.activateDoNotPublish(owner, eventId)).rejects.toBeInstanceOf(
      api.AccountChangedError,
    );
    expect(fetched).not.toHaveBeenCalled();
  });

  it.each<[number, string]>([
    [409, 'no_accepted_reference'],
    [403, 'not_member'],
    [404, 'not_found'],
  ])('activateDoNotPublish preserves %i %s without retry', async (status, code) => {
    signInAs();
    const fetched = answers(status, { error: { code, message: 'refused' } });
    globalThis.fetch = fetched;
    await expect(loadApi(BASE_URL).activateDoNotPublish(owner, eventId)).rejects.toMatchObject({
      status,
      code,
    });
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it('deleteEvent sends bodyless POST /events/{eventId}/delete', async () => {
    signInAs();
    const deletedAt = '2026-12-01T12:00:00.000Z';
    const fetched = answers(200, { deletedAt });
    globalThis.fetch = fetched;
    await expect(loadApi(BASE_URL).deleteEvent(eventId)).resolves.toEqual({ deletedAt });
    expect(fetched.mock.calls[0]?.[0]).toBe(`https://api.example.test/events/${eventId}/delete`);
    expect(fetched.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(fetched.mock.calls[0]?.[1]?.body).toBeUndefined();
  });

  it('archiveEvent sends bodyless POST /events/{eventId}/archive', async () => {
    signInAs();
    const archivedAt = '2026-12-01T12:00:00.000Z';
    const fetched = answers(200, { archivedAt });
    globalThis.fetch = fetched;
    await expect(loadApi(BASE_URL).archiveEvent(eventId)).resolves.toEqual({ archivedAt });
    expect(fetched.mock.calls[0]?.[0]).toBe(`https://api.example.test/events/${eventId}/archive`);
    expect(fetched.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(fetched.mock.calls[0]?.[1]?.body).toBeUndefined();
  });

  it.each<[number, string]>([
    [403, 'wrong_role'],
    [404, 'not_found'],
  ])('deleteEvent and archiveEvent preserve %i %s without retry', async (status, code) => {
    signInAs();
    const fetched = answers(status, { error: { code, message: 'refused' } });
    globalThis.fetch = fetched;
    const api = loadApi(BASE_URL);
    await expect(api.deleteEvent(eventId)).rejects.toMatchObject({ status, code });
    await expect(api.archiveEvent(eventId)).rejects.toMatchObject({ status, code });
    expect(fetched).toHaveBeenCalledTimes(2);
  });
});
