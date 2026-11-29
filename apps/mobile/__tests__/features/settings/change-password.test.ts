import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { AuthApiError } from '@supabase/supabase-js';

jest.mock('@/lib/supabase', () => ({ supabase: { auth: {} } }));

describe('change password validation & re-verification (S-29)', () => {
  const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  let getSession: jest.Mock<
    () => Promise<{
      data: { session: { user: { id: string; email?: string } } | null };
      error: unknown;
    }>
  >;
  let signInWithPassword: jest.Mock<
    (creds: {
      email: string;
      password: string;
    }) => Promise<{ data: { session: { user: { id: string } } | null }; error: unknown }>
  >;
  let updateUser: jest.Mock<(attrs: { password: string }) => Promise<{ error: unknown }>>;

  beforeEach(() => {
    getSession = jest.fn();
    signInWithPassword = jest.fn();
    updateUser = jest.fn();
  });

  function loadModule() {
    let mod: typeof import('@/features/settings/change-password');
    jest.isolateModules(() => {
      mod = jest.requireActual('@/features/settings/change-password');
    });
    return mod!;
  }

  it('validates empty current password, min 8 chars, confirmation match, and reusing current password', () => {
    const { validatePasswordChange } = loadModule();
    expect(validatePasswordChange('', 'newpass123', 'newpass123').current).toMatch(
      /current password/i,
    );
    expect(validatePasswordChange('oldpass1', 'short', 'short').next).toMatch(/8 characters/);
    expect(validatePasswordChange('oldpass1', 'newpass123', 'mismatch1').confirm).toMatch(/match/i);
    expect(validatePasswordChange('samepass1', 'samepass1', 'samepass1').next).toMatch(
      /different/i,
    );
    expect(validatePasswordChange('oldpass1', 'newpass123', 'newpass123')).toEqual({
      current: null,
      next: null,
      confirm: null,
    });
  });

  it('verifies current password with signInWithPassword before calling updateUser', async () => {
    const order: string[] = [];
    getSession.mockResolvedValue({
      data: { session: { user: { id: owner, email: 'u@example.com' } } },
      error: null,
    });
    signInWithPassword.mockImplementation(async () => {
      order.push('verify');
      return { data: { session: { user: { id: owner } } }, error: null };
    });
    updateUser.mockImplementation(async () => {
      order.push('update');
      return { error: null };
    });

    const { submitPasswordChange } = loadModule();
    await expect(
      submitPasswordChange(owner, 'oldpass123', 'newpass123', {
        getSession,
        signInWithPassword,
        updateUser,
      }),
    ).resolves.toEqual({ ok: true });
    expect(order).toEqual(['verify', 'update']);
    expect(signInWithPassword).toHaveBeenCalledWith({
      email: 'u@example.com',
      password: 'oldpass123',
    });
    expect(updateUser).toHaveBeenCalledWith({ password: 'newpass123' });
  });

  it('refuses wrong current password and never calls updateUser', async () => {
    getSession.mockResolvedValue({
      data: { session: { user: { id: owner, email: 'u@example.com' } } },
      error: null,
    });
    signInWithPassword.mockResolvedValue({
      data: { session: null },
      error: new AuthApiError('Invalid login credentials', 400, 'invalid_credentials'),
    });

    const { submitPasswordChange } = loadModule();
    const result = await submitPasswordChange(owner, 'wrongpass', 'newpass123', {
      getSession,
      signInWithPassword,
      updateUser,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.field).toBe('current');
      expect(result.message).toMatch(/current password/i);
    }
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('aborts and never calls updateUser when the session belongs to another account', async () => {
    getSession.mockResolvedValue({
      data: { session: { user: { id: other, email: 'other@example.com' } } },
      error: null,
    });

    const { submitPasswordChange } = loadModule();
    const result = await submitPasswordChange(owner, 'oldpass123', 'newpass123', {
      getSession,
      signInWithPassword,
      updateUser,
    });
    expect(result.ok).toBe(false);
    expect(signInWithPassword).not.toHaveBeenCalled();
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('aborts before updateUser if the verified session belongs to another account', async () => {
    getSession.mockResolvedValue({
      data: { session: { user: { id: owner, email: 'u@example.com' } } },
      error: null,
    });
    signInWithPassword.mockResolvedValue({
      data: { session: { user: { id: other } } },
      error: null,
    });

    const { submitPasswordChange } = loadModule();
    const result = await submitPasswordChange(owner, 'oldpass123', 'newpass123', {
      getSession,
      signInWithPassword,
      updateUser,
    });
    expect(result.ok).toBe(false);
    expect(updateUser).not.toHaveBeenCalled();
  });
});
