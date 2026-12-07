// The screen catalog's current state, read by the request layer (D-198). Kept apart from
// session.ts, which turns the catalog on and reaches into the query client and Supabase, so that
// src/lib/api.ts can load the transport without them.
import type { AuthStatus } from '@/stores/auth';
import type { CatalogRole, CatalogState } from '@/features/catalog/world';

export interface CatalogSession {
  state: CatalogState;
  role: CatalogRole;
  theme: 'light' | 'dark';
  auth: AuthStatus;
  consentRequired: boolean;
  unavailable: boolean;
}

let session: CatalogSession | null = null;

export function catalogSession(): CatalogSession {
  if (session === null) throw new Error('The screen catalog is not on.');
  return session;
}

// Returns true the first time, when the caller sets up what lasts for the rest of the run.
export function setCatalogSession(next: CatalogSession): boolean {
  const first = session === null;
  session = next;
  return first;
}
