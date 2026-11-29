import { isAuthApiError } from '@supabase/supabase-js';

import { authErrorMessage } from '@/features/auth/messages';
import { passwordError } from '@/features/auth/validation';
import { supabase } from '@/lib/supabase';

export interface PasswordValidation {
  current: string | null;
  next: string | null;
  confirm: string | null;
}

export function validatePasswordChange(
  current: string,
  next: string,
  confirm: string,
): PasswordValidation {
  const currentErr = current.length === 0 ? 'Enter your current password.' : null;
  const nextErr =
    passwordError(next) ??
    (current.length > 0 && next === current
      ? 'Choose a different password from your current one.'
      : null);
  const confirmErr = confirm !== next ? 'The passwords do not match.' : null;
  return { current: currentErr, next: nextErr, confirm: confirmErr };
}

export interface PasswordChangeDeps {
  getSession: () => Promise<{
    data: { session: { user: { id: string; email?: string } } | null };
    error: unknown;
  }>;
  signInWithPassword: (credentials: { email: string; password: string }) => Promise<{
    data: { session: { user: { id: string } } | null };
    error: unknown;
  }>;
  updateUser: (attributes: { password: string }) => Promise<{ error: unknown }>;
}

const defaultDeps: PasswordChangeDeps = {
  getSession: () => supabase.auth.getSession(),
  signInWithPassword: (credentials) => supabase.auth.signInWithPassword(credentials),
  updateUser: (attributes) => supabase.auth.updateUser(attributes),
};

export type PasswordChangeResult =
  { ok: true } | { ok: false; field: 'current' | 'form'; message: string };

// Verifies the current password with Supabase Auth before updating to the new password, preventing
// an unlocked shared phone from taking over an account without knowing the secret (spec §4.1,
// D-109, D-183).
export async function submitPasswordChange(
  owner: string,
  currentPassword: string,
  newPassword: string,
  deps: PasswordChangeDeps = defaultDeps,
): Promise<PasswordChangeResult> {
  const { data: sessionData, error: sessionError } = await deps.getSession();
  const session = sessionData.session;
  if (sessionError || !session || session.user.id !== owner || !session.user.email) {
    return {
      ok: false,
      field: 'form',
      message: 'Your session changed. Open Change Password again.',
    };
  }

  let verifyResult: { data: { session: { user: { id: string } } | null }; error: unknown };
  try {
    verifyResult = await deps.signInWithPassword({
      email: session.user.email,
      password: currentPassword,
    });
  } catch (thrown) {
    return {
      ok: false,
      field: 'form',
      message: authErrorMessage(thrown, 'login'),
    };
  }

  if (verifyResult.error) {
    if (isAuthApiError(verifyResult.error) && verifyResult.error.code === 'invalid_credentials') {
      return {
        ok: false,
        field: 'current',
        message: 'Your current password is incorrect.',
      };
    }
    return {
      ok: false,
      field: 'form',
      message: authErrorMessage(verifyResult.error, 'login'),
    };
  }

  if (!verifyResult.data.session || verifyResult.data.session.user.id !== owner) {
    return {
      ok: false,
      field: 'form',
      message: 'Your session changed. Open Change Password again.',
    };
  }

  try {
    const { error: updateError } = await deps.updateUser({ password: newPassword });
    if (updateError) {
      return {
        ok: false,
        field: 'form',
        message: authErrorMessage(updateError, 'setPassword'),
      };
    }
    return { ok: true };
  } catch (thrown) {
    return {
      ok: false,
      field: 'form',
      message: authErrorMessage(thrown, 'setPassword'),
    };
  }
}
