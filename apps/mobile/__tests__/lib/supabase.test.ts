import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import type * as SupabaseModule from '@/lib/supabase';

type SupabaseLib = typeof SupabaseModule;
type ClientOptions = {
  auth: {
    storage: {
      getItem: (key: string) => string | null;
      setItem: (key: string, value: string) => void;
      removeItem: (key: string) => void;
    };
    storageKey: string;
    flowType: string;
    detectSessionInUrl: boolean;
    persistSession: boolean;
    autoRefreshToken: boolean;
  };
  global: { fetch: typeof fetch };
};

// MMKV's own Jest mock starts empty on every load, and these tests need a session to be in
// storage before lib/supabase reads it, so each store id keeps a Map that outlives each load.
const mockStores = new Map<string, Map<string, string>>();
const mockMmkvConfigs: { id: string; encryptionKey?: string; encryptionType?: string }[] = [];
function mockStoreFor(id: string): Map<string, string> {
  let store = mockStores.get(id);
  if (!store) {
    store = new Map<string, string>();
    mockStores.set(id, store);
  }
  return store;
}
// The stores opened since the last load(). Deleting one of those frees memory that MMKV's own
// foreground listener still uses, which crashes the app, so the mock refuses it.
const mockOpen = new Set<string>();
jest.mock('react-native-mmkv', () => ({
  createMMKV: (config: { id: string; encryptionKey?: string; encryptionType?: string }) => {
    mockMmkvConfigs.push(config);
    mockOpen.add(config.id);
    const store = mockStoreFor(config.id);
    return {
      getString: (key: string) => store.get(key),
      set: (key: string, value: string) => {
        store.set(key, value);
      },
      remove: (key: string) => store.delete(key),
      clearAll: () => store.clear(),
    };
  },
  deleteMMKV: (id: string) => {
    if (mockOpen.has(id)) throw new Error(`deleteMMKV(${id}) while it is open`);
    return mockStores.delete(id);
  },
  existsMMKV: (id: string) => mockStores.has(id),
}));

const mockSecureStore = new Map<string, string>();
const mockSecureStoreSet = jest.fn(
  (key: string, value: string, _options?: { keychainAccessible?: number }) => {
    mockSecureStore.set(key, value);
  },
);
const mockSecureStoreGet = jest.fn(
  (key: string, _options?: { keychainAccessible?: number }) => mockSecureStore.get(key) ?? null,
);
jest.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 2,
  getItem: (key: string, options?: { keychainAccessible?: number }) =>
    mockSecureStoreGet(key, options),
  setItem: (key: string, value: string, options?: { keychainAccessible?: number }) =>
    mockSecureStoreSet(key, value, options),
}));

// The real client would start auth-js's refresh timer and keep Jest alive.
const mockCreateClient = jest.fn((_url: string, _key: string, _options: ClientOptions) => ({
  auth: { startAutoRefresh: jest.fn(), stopAutoRefresh: jest.fn() },
}));
jest.mock('@supabase/supabase-js', () => ({ createClient: mockCreateClient }));

const mockGetRandomValues = jest.fn(<T>(array: T) => {
  if (array instanceof Uint8Array) {
    for (let i = 0; i < array.length; i++) array[i] = (i + 1) & 0xff;
  }
  return array;
});
jest.mock('expo-crypto', () => ({ getRandomValues: mockGetRandomValues }));

const STORAGE_KEY = 'momentlens-auth';
const LEGACY_STORE_ID = 'supabase-auth';
const ENCRYPTED_STORE_ID = 'supabase-auth-v2';
const KEY_NAME = 'momentlens-auth-mmkv-key';
const originalFetch = globalThis.fetch;
const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

function load(): SupabaseLib {
  let lib: SupabaseLib | undefined;
  mockOpen.clear();
  jest.isolateModules(() => {
    lib = jest.requireActual<SupabaseLib>('@/lib/supabase');
  });
  if (lib === undefined) {
    throw new Error('lib/supabase did not load');
  }
  return lib;
}

function optionsPassed(): ClientOptions {
  const options = mockCreateClient.mock.calls.at(-1)?.[2];
  if (options === undefined) {
    throw new Error('createClient was never called');
  }
  return options;
}

function storedSession(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    access_token: 'access',
    refresh_token: 'refresh',
    expires_at: 1_900_000_000,
    expires_in: 3600,
    token_type: 'bearer',
    user: { id: 'user-a' },
    ...overrides,
  });
}

beforeEach(() => {
  process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://project.supabase.test';
  process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_test';
});

afterEach(() => {
  mockStores.clear();
  mockMmkvConfigs.length = 0;
  mockSecureStore.clear();
  jest.clearAllMocks();
  mockSecureStoreSet.mockImplementation((key, value) => {
    mockSecureStore.set(key, value);
  });
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
  if (cryptoDescriptor) {
    Object.defineProperty(globalThis, 'crypto', cryptoDescriptor);
  }
  delete process.env.EXPO_PUBLIC_SUPABASE_URL;
  delete process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
});

describe('the client', () => {
  it('uses PKCE, keeps the session in MMKV under its own key and ignores URLs', () => {
    load();

    const [url, key] = mockCreateClient.mock.calls[0]!;
    const { auth } = optionsPassed();
    expect(url).toBe('https://project.supabase.test');
    expect(key).toBe('sb_publishable_test');
    expect(auth).toMatchObject({
      storageKey: STORAGE_KEY,
      flowType: 'pkce',
      detectSessionInUrl: false,
      persistSession: true,
      autoRefreshToken: true,
    });

    auth.storage.setItem('some-key', 'value');
    expect(mockStoreFor(ENCRYPTED_STORE_ID).get('some-key')).toBe('value');
    expect(auth.storage.getItem('some-key')).toBe('value');
    auth.storage.removeItem('some-key');
    expect(auth.storage.getItem('some-key')).toBeNull();
  });

  it('encrypts auth MMKV with a 32-byte key stored in expo-secure-store and reuses it across launches', () => {
    load();

    expect(mockSecureStoreSet).toHaveBeenCalledWith(KEY_NAME, expect.any(String), {
      keychainAccessible: 2,
    });
    const key = mockSecureStore.get(KEY_NAME);
    expect(key).toHaveLength(32);
    expect(mockMmkvConfigs).toContainEqual({
      id: ENCRYPTED_STORE_ID,
      encryptionKey: key,
      encryptionType: 'AES-256',
    });

    mockSecureStoreSet.mockClear();
    load();
    expect(mockSecureStoreSet).not.toHaveBeenCalled();
  });

  it('migrates a plaintext legacy session into encrypted storage and wipes the plaintext copy', () => {
    mockStoreFor(LEGACY_STORE_ID).set(
      STORAGE_KEY,
      storedSession({ user: { id: 'migrated-user' } }),
    );

    const lib = load();

    expect(lib.userIdAtLaunch).toBe('migrated-user');
    expect(lib.storedSessionUserId()).toBe('migrated-user');
    expect(mockStoreFor(ENCRYPTED_STORE_ID).get(STORAGE_KEY)).toBeDefined();
    expect(mockStoreFor(LEGACY_STORE_ID).size).toBe(0);

    lib.removeStoredSession();
    expect(lib.storedSessionUserId()).toBeNull();
    expect(mockStoreFor(ENCRYPTED_STORE_ID).get(STORAGE_KEY)).toBeUndefined();
  });

  it('deletes the emptied plaintext file at the next launch, and keeps the session', () => {
    mockStoreFor(LEGACY_STORE_ID).set(STORAGE_KEY, storedSession());
    load();
    // An emptied MMKV file still holds the tokens' bytes, so the file has to go too.
    expect(mockStores.has(LEGACY_STORE_ID)).toBe(true);
    expect(load().userIdAtLaunch).toBe('user-a');
    expect(mockStores.has(LEGACY_STORE_ID)).toBe(false);
    expect(load().userIdAtLaunch).toBe('user-a');
  });

  it('deletes an emptied plaintext file an earlier build left behind, signed out or not', () => {
    mockStoreFor(LEGACY_STORE_ID);
    load();
    load();
    expect(mockStores.has(LEGACY_STORE_ID)).toBe(false);
  });

  describe('when the phone keystore throws', () => {
    const refuse = () => {
      throw new Error('Keystore operation failed');
    };

    it('keeps the key and the stored session for the next launch', () => {
      load();
      const key = mockSecureStore.get(KEY_NAME);
      mockStoreFor(ENCRYPTED_STORE_ID).set(STORAGE_KEY, storedSession());

      mockSecureStoreGet.mockImplementationOnce(refuse);
      expect(load().userIdAtLaunch).toBeNull();
      expect(mockSecureStore.get(KEY_NAME)).toBe(key);

      expect(load().userIdAtLaunch).toBe('user-a');
    });

    it('starts the app when a first key cannot be written, and the session lasts the launch', () => {
      mockSecureStoreSet.mockImplementation(refuse);
      const lib = load();
      const { storage } = optionsPassed().auth;
      storage.setItem(STORAGE_KEY, storedSession({ user: { id: 'user-b' } }));
      expect(lib.storedSessionUserId()).toBe('user-b');
      expect(mockStoreFor(ENCRYPTED_STORE_ID).size).toBe(0);
      lib.removeStoredSession();
      expect(lib.storedSessionUserId()).toBeNull();
    });

    it('keeps a new sign-in under a new key, and never shows the older session again', () => {
      load();
      mockStoreFor(ENCRYPTED_STORE_ID).set(STORAGE_KEY, storedSession());
      const { length } = mockMmkvConfigs;

      mockSecureStoreGet.mockImplementationOnce(refuse);
      load();
      const { storage } = optionsPassed().auth;
      storage.setItem(`${STORAGE_KEY}-code-verifier`, 'verifier');
      // Only a session replaces the stored one.
      expect(mockStoreFor(ENCRYPTED_STORE_ID).has(STORAGE_KEY)).toBe(true);
      storage.setItem(STORAGE_KEY, storedSession({ user: { id: 'user-b' } }));
      expect(storage.getItem(`${STORAGE_KEY}-code-verifier`)).toBe('verifier');
      expect(mockMmkvConfigs.slice(length).at(-1)).toMatchObject({ id: ENCRYPTED_STORE_ID });

      expect(load().userIdAtLaunch).toBe('user-b');
    });

    it('leaves a session from before S-41 where it is until the key can be read', () => {
      mockStoreFor(LEGACY_STORE_ID).set(STORAGE_KEY, storedSession());
      mockSecureStoreGet.mockImplementationOnce(refuse);
      expect(load().userIdAtLaunch).toBe('user-a');
      expect(mockStoreFor(LEGACY_STORE_ID).has(STORAGE_KEY)).toBe(true);

      expect(load().userIdAtLaunch).toBe('user-a');
      expect(mockStoreFor(LEGACY_STORE_ID).has(STORAGE_KEY)).toBe(false);
    });
  });

  it('refuses to load without the Supabase URL', () => {
    delete process.env.EXPO_PUBLIC_SUPABASE_URL;

    expect(() => load()).toThrow('EXPO_PUBLIC_SUPABASE_URL');
  });

  it('refuses to load without the publishable key', () => {
    delete process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

    expect(() => load()).toThrow('EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY');
  });

  it('gives up on an Auth request after 10 seconds, so a hung refresh cannot hold the app', async () => {
    jest.useFakeTimers();
    globalThis.fetch = jest.fn<typeof fetch>(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          );
        }),
    );
    load();

    let settled = false;
    const result = optionsPassed()
      .global.fetch('https://project.supabase.test/auth/v1/token')
      .catch((e: unknown) => {
        settled = true;
        return e;
      });

    await jest.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(((await result) as Error).name).toBe('AbortError');
  });

  it("passes auth-js's own abort through", async () => {
    globalThis.fetch = jest.fn<typeof fetch>(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          );
        }),
    );
    load();
    const controller = new AbortController();

    const result = optionsPassed()
      .global.fetch('https://project.supabase.test/auth/v1/token', { signal: controller.signal })
      .catch((e: unknown) => e);
    controller.abort();

    expect(((await result) as Error).name).toBe('AbortError');
  });
});

describe('the stored session', () => {
  it('knows who was signed in at launch, before auth-js can remove the session', () => {
    mockStoreFor(ENCRYPTED_STORE_ID).set(STORAGE_KEY, storedSession());

    expect(load().userIdAtLaunch).toBe('user-a');
  });

  it('reads the user of the session in storage now', () => {
    const lib = load();
    expect(lib.storedSessionUserId()).toBeNull();

    mockStoreFor(ENCRYPTED_STORE_ID).set(STORAGE_KEY, storedSession({ user: { id: 'user-b' } }));
    expect(lib.storedSessionUserId()).toBe('user-b');

    lib.removeStoredSession();
    expect(lib.storedSessionUserId()).toBeNull();
  });

  it('treats storage auth-js would reject as no session', () => {
    const lib = load();

    mockStoreFor(ENCRYPTED_STORE_ID).set(STORAGE_KEY, '{not json');
    expect(lib.storedSessionUserId()).toBeNull();

    mockStoreFor(ENCRYPTED_STORE_ID).set(STORAGE_KEY, storedSession({ refresh_token: undefined }));
    expect(lib.storedSessionUserId()).toBeNull();

    mockStoreFor(ENCRYPTED_STORE_ID).set(STORAGE_KEY, storedSession({ user: null }));
    expect(lib.storedSessionUserId()).toBeNull();
  });
});

describe('crypto.getRandomValues', () => {
  it('comes from expo-crypto when the runtime has no crypto, as React Native has none', () => {
    Object.defineProperty(globalThis, 'crypto', {
      value: undefined,
      configurable: true,
      writable: true,
    });

    load();

    const installed = (globalThis as unknown as { crypto?: Record<string, unknown> }).crypto;
    expect(installed?.getRandomValues).toBe(mockGetRandomValues);
    // Only getRandomValues. A crypto.subtle without importKey would break auth-js's getClaims.
    expect(installed && 'subtle' in installed).toBe(false);
  });

  it('leaves a runtime crypto alone', () => {
    const existing = { getRandomValues: jest.fn() };
    Object.defineProperty(globalThis, 'crypto', {
      value: existing,
      configurable: true,
      writable: true,
    });

    load();

    expect((globalThis as { crypto?: unknown }).crypto).toBe(existing);
  });
});
