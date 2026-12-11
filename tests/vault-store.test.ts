import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { VaultWrongPassphraseError } from '../src/vault/crypto';
import {
  VAULT_AUTOLOCK_ALARM,
  VAULT_CIPHERTEXT_KEY,
  VAULT_CONVENIENCE_KEY,
  VAULT_META_KEY,
  VAULT_SESSION_KEY,
  VaultLocalAccessLevelError,
  VaultLockedError,
  VaultOptInRequiredError,
  VaultReauthRequiredError,
  VaultStore,
} from '../src/vault/vault-store';

describe('WS-2 VaultStore modes, isolation, and auto-lock (INV-004)', () => {
  let syncSetSpy: ReturnType<typeof vi.spyOn>;
  let syncRemoveSpy: ReturnType<typeof vi.spyOn>;
  let syncClearSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fakeBrowser.reset();
    syncSetSpy = vi.spyOn(fakeBrowser.storage.sync, 'set');
    syncRemoveSpy = vi.spyOn(fakeBrowser.storage.sync, 'remove');
    syncClearSpy = vi.spyOn(fakeBrowser.storage.sync, 'clear');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    expect(syncSetSpy).not.toHaveBeenCalled();
    expect(syncRemoveSpy).not.toHaveBeenCalled();
    expect(syncClearSpy).not.toHaveBeenCalled();
  });

  it('encrypts secrets at rest in storage.local and caches decrypted keys only in storage.session', async () => {
    const store = new VaultStore();
    await store.initializeVault('master-pass-1');

    await store.setCredential({
      providerId: 'openai-responses',
      apiKey: 'sk-live-secret-999',
    });

    const localDump = await fakeBrowser.storage.local.get(null);
    const sessionDump = await fakeBrowser.storage.session.get(null);

    expect(JSON.stringify(localDump)).not.toContain('sk-live-secret-999');
    expect(localDump[VAULT_CIPHERTEXT_KEY]).toBeDefined();
    expect(localDump[VAULT_CONVENIENCE_KEY]).toBeUndefined();
    expect(localDump[VAULT_META_KEY]).toMatchObject({ mode: 'vault' });

    expect(JSON.stringify(sessionDump)).toContain('sk-live-secret-999');
    expect(sessionDump[VAULT_SESSION_KEY]).toBeDefined();

    await store.lock();
    const afterLockSession = await fakeBrowser.storage.session.get(null);
    expect(afterLockSession[VAULT_SESSION_KEY]).toBeUndefined();
    await expect(
      store.getCredential('openai-responses'),
    ).rejects.toBeInstanceOf(VaultLockedError);

    await expect(store.unlock('wrong-pass')).rejects.toBeInstanceOf(
      VaultWrongPassphraseError,
    );

    const deriveSpy = vi.spyOn(crypto.subtle, 'deriveKey');
    await store.unlock('master-pass-1');
    expect(deriveSpy).toHaveBeenCalledTimes(1);
    const restored = await store.getCredential('openai-responses');
    expect(restored?.apiKey).toBe('sk-live-secret-999');
  });

  it('requires passphrase re-auth for writes after fresh instance reload while unlocked', async () => {
    const store1 = new VaultStore();
    await store1.initializeVault('panel-pass');
    await store1.setCredential({
      providerId: 'anthropic',
      apiKey: 'sk-ant-1',
    });

    // Simulate Side Panel reload: storage.session still has unlocked cache,
    // but in-memory non-extractable CryptoKey is gone.
    const store2 = new VaultStore();
    const cred = await store2.getCredential('anthropic');
    expect(cred?.apiKey).toBe('sk-ant-1');

    await expect(
      store2.setCredential({ providerId: 'gemini', apiKey: 'AIza-test' }),
    ).rejects.toBeInstanceOf(VaultReauthRequiredError);

    const beforeAttempt =
      await fakeBrowser.storage.local.get(VAULT_CIPHERTEXT_KEY);
    await expect(
      store2.setCredential(
        { providerId: 'gemini', apiKey: 'AIza-test' },
        { passphrase: 'wrong-typo-passphrase' },
      ),
    ).rejects.toBeInstanceOf(VaultWrongPassphraseError);
    const afterFailedAttempt =
      await fakeBrowser.storage.local.get(VAULT_CIPHERTEXT_KEY);
    expect(afterFailedAttempt[VAULT_CIPHERTEXT_KEY]).toEqual(
      beforeAttempt[VAULT_CIPHERTEXT_KEY],
    );

    await store2.setCredential(
      { providerId: 'gemini', apiKey: 'AIza-test' },
      { passphrase: 'panel-pass' },
    );
    expect((await store2.getCredential('gemini'))?.apiKey).toBe('AIza-test');

    await store2.lock();
    await store2.unlock('panel-pass');
    expect((await store2.getCredential('gemini'))?.apiKey).toBe('AIza-test');
  });

  it('supports session-only mode with zero credentials or ciphertext in storage.local', async () => {
    const store = new VaultStore();
    await store.setMode('session');

    await store.setCredential({
      providerId: 'openrouter',
      apiKey: 'sk-or-ephemeral',
    });

    const localDump = await fakeBrowser.storage.local.get(null);
    expect(localDump[VAULT_CIPHERTEXT_KEY]).toBeUndefined();
    expect(localDump[VAULT_CONVENIENCE_KEY]).toBeUndefined();
    expect(JSON.stringify(localDump)).not.toContain('sk-or-ephemeral');

    expect((await store.getCredential('openrouter'))?.apiKey).toBe(
      'sk-or-ephemeral',
    );

    await store.lock();
    const status = await store.getStatus();
    expect(status.mode).toBe('session');
    expect(status.locked).toBe(true);
    expect(status.providerIds).toEqual([]);
  });

  it('requires explicit opt-in for convenience mode and sets TRUSTED_CONTEXTS access level', async () => {
    const setAccessLevelSpy = vi
      .spyOn(fakeBrowser.storage.local, 'setAccessLevel')
      .mockResolvedValue(undefined);

    const store = new VaultStore();
    await expect(store.setMode('convenience')).rejects.toBeInstanceOf(
      VaultOptInRequiredError,
    );

    await store.setMode('convenience', { explicitOptIn: true });
    expect(setAccessLevelSpy).toHaveBeenCalledWith({
      accessLevel: 'TRUSTED_CONTEXTS',
    });

    await store.setCredential({
      providerId: 'ollama',
      apiKey: '',
      baseUrl: 'http://localhost:11434/v1',
    });

    const localDump = await fakeBrowser.storage.local.get(null);
    const sessionDump = await fakeBrowser.storage.session.get(null);
    expect(localDump[VAULT_CONVENIENCE_KEY]).toBeDefined();
    expect(sessionDump[VAULT_SESSION_KEY]).toBeUndefined();
    expect((await store.getCredential('ollama'))?.baseUrl).toBe(
      'http://localhost:11434/v1',
    );
  });

  it('clears storage.session when auto-lock alarm fires', async () => {
    const store = new VaultStore();
    await store.setAutoLockMinutes(5);
    await store.initializeVault('alarm-pass');
    await store.setCredential({
      providerId: 'openai-chat',
      apiKey: 'sk-autolock-test',
    });

    const alarm = await fakeBrowser.alarms.get(VAULT_AUTOLOCK_ALARM);
    expect(alarm?.name).toBe(VAULT_AUTOLOCK_ALARM);

    const unsubscribe = store.registerAutoLockListener();
    try {
      await fakeBrowser.alarms.onAlarm.trigger({
        name: VAULT_AUTOLOCK_ALARM,
        scheduledTime: Date.now(),
        persistAcrossSessions: false,
      });
      // Allow async listener promise to settle
      await vi.waitFor(async () => {
        const sessionDump = await fakeBrowser.storage.session.get(null);
        expect(sessionDump[VAULT_SESSION_KEY]).toBeUndefined();
      });

      const status = await store.getStatus();
      expect(status.locked).toBe(true);
    } finally {
      unsubscribe();
    }
  });

  it('changes passphrase cleanly and rejects old passphrase afterward', async () => {
    const store = new VaultStore();
    await store.initializeVault('old-pass');
    await store.setCredential({
      providerId: 'anthropic',
      apiKey: 'sk-ant-rotate',
    });

    await store.changePassphrase('old-pass', 'new-pass');
    await store.lock();

    await expect(store.unlock('old-pass')).rejects.toBeInstanceOf(
      VaultWrongPassphraseError,
    );
    await store.unlock('new-pass');
    expect((await store.getCredential('anthropic'))?.apiKey).toBe(
      'sk-ant-rotate',
    );
  });

  it('throws VaultLockedError and preserves ciphertext when setMode requests preserveCredentials while locked', async () => {
    const store = new VaultStore();
    await store.initializeVault('keep-me-pass');
    await store.setCredential({
      providerId: 'openai-responses',
      apiKey: 'sk-preserved',
    });
    await store.lock();

    const beforeSwitch =
      await fakeBrowser.storage.local.get(VAULT_CIPHERTEXT_KEY);

    await expect(
      store.setMode('session', { preserveCredentials: true }),
    ).rejects.toBeInstanceOf(VaultLockedError);

    await expect(
      store.setMode('convenience', {
        explicitOptIn: true,
        preserveCredentials: true,
      }),
    ).rejects.toBeInstanceOf(VaultLockedError);

    const afterSwitch = await fakeBrowser.storage.local.get([
      VAULT_CIPHERTEXT_KEY,
      VAULT_META_KEY,
    ]);
    expect(afterSwitch[VAULT_CIPHERTEXT_KEY]).toEqual(
      beforeSwitch[VAULT_CIPHERTEXT_KEY],
    );
    expect(afterSwitch[VAULT_META_KEY]).toMatchObject({ mode: 'vault' });

    await store.unlock('keep-me-pass');
    expect((await store.getCredential('openai-responses'))?.apiKey).toBe(
      'sk-preserved',
    );
  });

  it('fails closed when storage.local.setAccessLevel exists and rejects', async () => {
    vi.spyOn(fakeBrowser.storage.local, 'setAccessLevel').mockRejectedValue(
      new Error('TRUSTED_CONTEXTS rejected'),
    );

    const store = new VaultStore();
    await store.initializeVault('vault-pass');
    await store.setCredential({
      providerId: 'openai-responses',
      apiKey: 'sk-must-stay-encrypted',
    });

    const beforeCiphertext =
      await fakeBrowser.storage.local.get(VAULT_CIPHERTEXT_KEY);

    await expect(
      store.setMode('convenience', {
        explicitOptIn: true,
        allowUnrestrictedLocalStorage: true,
        preserveCredentials: true,
      }),
    ).rejects.toBeInstanceOf(VaultLocalAccessLevelError);

    const localDump = await fakeBrowser.storage.local.get(null);
    expect(localDump[VAULT_CONVENIENCE_KEY]).toBeUndefined();
    expect(localDump[VAULT_CIPHERTEXT_KEY]).toEqual(
      beforeCiphertext[VAULT_CIPHERTEXT_KEY],
    );
    expect(localDump[VAULT_META_KEY]).toMatchObject({ mode: 'vault' });
  });

  it('requires allowUnrestrictedLocalStorage consent when storage.local.setAccessLevel is unavailable (Firefox)', async () => {
    const firefoxLocal = {
      get: fakeBrowser.storage.local.get.bind(fakeBrowser.storage.local),
      set: fakeBrowser.storage.local.set.bind(fakeBrowser.storage.local),
      remove: fakeBrowser.storage.local.remove.bind(fakeBrowser.storage.local),
    };
    const store = new VaultStore({ localStorage: firefoxLocal });
    await store.initializeVault('ff-pass');
    await store.setCredential({
      providerId: 'anthropic',
      apiKey: 'sk-ff-secret',
    });

    const beforeCiphertext =
      await fakeBrowser.storage.local.get(VAULT_CIPHERTEXT_KEY);

    await expect(
      store.setMode('convenience', {
        explicitOptIn: true,
        preserveCredentials: true,
      }),
    ).rejects.toBeInstanceOf(VaultLocalAccessLevelError);

    const afterRejected = await fakeBrowser.storage.local.get(null);
    expect(afterRejected[VAULT_CONVENIENCE_KEY]).toBeUndefined();
    expect(afterRejected[VAULT_CIPHERTEXT_KEY]).toEqual(
      beforeCiphertext[VAULT_CIPHERTEXT_KEY],
    );

    await store.setMode('convenience', {
      explicitOptIn: true,
      allowUnrestrictedLocalStorage: true,
      preserveCredentials: true,
    });
    expect((await store.getCredential('anthropic'))?.apiKey).toBe(
      'sk-ff-secret',
    );
    await store.setCredential({
      providerId: 'gemini',
      apiKey: 'AIza-ff-2',
    });
    expect((await store.getCredential('gemini'))?.apiKey).toBe('AIza-ff-2');
  });

  it('preserves old VAULT_CIPHERTEXT_KEY if writing target storage fails during setMode', async () => {
    const store = new VaultStore();
    await store.initializeVault('preserve-atomic-pass');
    await store.setCredential({
      providerId: 'openai-responses',
      apiKey: 'sk-atomic',
    });

    const beforeCiphertext =
      await fakeBrowser.storage.local.get(VAULT_CIPHERTEXT_KEY);

    const sessionSetSpy = vi
      .spyOn(fakeBrowser.storage.session, 'set')
      .mockRejectedValueOnce(new Error('session quota exceeded'));

    await expect(
      store.setMode('session', { preserveCredentials: true }),
    ).rejects.toThrow('session quota exceeded');

    sessionSetSpy.mockRestore();

    const afterFailedSwitch = await fakeBrowser.storage.local.get([
      VAULT_CIPHERTEXT_KEY,
      VAULT_META_KEY,
    ]);
    expect(afterFailedSwitch[VAULT_CIPHERTEXT_KEY]).toEqual(
      beforeCiphertext[VAULT_CIPHERTEXT_KEY],
    );
    expect(afterFailedSwitch[VAULT_META_KEY]).toMatchObject({ mode: 'vault' });
  });

  it('preserves old convenience credentials and mode when local.set(meta) fails during convenience -> session/vault', async () => {
    vi.spyOn(fakeBrowser.storage.local, 'setAccessLevel').mockResolvedValue(
      undefined,
    );

    const store = new VaultStore();
    await store.setMode('convenience', { explicitOptIn: true });
    await store.setCredential({
      providerId: 'gemini',
      apiKey: 'sk-stale-convenience',
    });

    const originalSet = fakeBrowser.storage.local.set.bind(
      fakeBrowser.storage.local,
    );
    const localSetSpy = vi
      .spyOn(fakeBrowser.storage.local, 'set')
      .mockImplementation(async (items) => {
        if (Object.hasOwn(items, VAULT_META_KEY)) {
          throw new Error('meta write rejected');
        }
        return originalSet(items);
      });

    await expect(
      store.setMode('session', { preserveCredentials: true }),
    ).rejects.toThrow('meta write rejected');

    expect((await store.getStatus()).mode).toBe('convenience');
    expect((await store.getCredential('gemini'))?.apiKey).toBe(
      'sk-stale-convenience',
    );

    await expect(
      store.setMode('vault', {
        passphrase: 'new-vault-pass',
        preserveCredentials: true,
      }),
    ).rejects.toThrow('meta write rejected');

    expect((await store.getStatus()).mode).toBe('convenience');
    const localDump = await fakeBrowser.storage.local.get(null);
    expect(localDump[VAULT_CIPHERTEXT_KEY]).toBeUndefined();
    expect((await store.getCredential('gemini'))?.apiKey).toBe(
      'sk-stale-convenience',
    );

    localSetSpy.mockRestore();
  });

  it('wipes plaintext atomically even when follow-up local.remove rejects', async () => {
    const rawMap = new Map<string, unknown>();
    const literalLocal = {
      get: async (
        keys?: string | string[] | Record<string, unknown> | null,
      ) => {
        if (keys === null || keys === undefined) {
          return Object.fromEntries(rawMap.entries());
        }
        if (typeof keys === 'string') {
          return rawMap.has(keys) ? { [keys]: rawMap.get(keys) } : {};
        }
        if (Array.isArray(keys)) {
          const out: Record<string, unknown> = {};
          for (const k of keys) {
            if (rawMap.has(k)) out[k] = rawMap.get(k);
          }
          return out;
        }
        const out: Record<string, unknown> = {};
        for (const [k, def] of Object.entries(keys)) {
          out[k] = rawMap.has(k) ? rawMap.get(k) : def;
        }
        return out;
      },
      set: async (items: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(items)) {
          rawMap.set(k, v);
        }
      },
      remove: async () => {
        throw new Error('cleanup remove rejected');
      },
      setAccessLevel: async () => undefined,
    };

    const store = new VaultStore({ localStorage: literalLocal });
    await store.setMode('convenience', { explicitOptIn: true });
    await store.setCredential({
      providerId: 'gemini',
      apiKey: 'sk-must-not-linger',
    });

    await store.setMode('session', { preserveCredentials: true });
    expect((await store.getStatus()).mode).toBe('session');
    expect(rawMap.get(VAULT_CONVENIENCE_KEY)).toBeNull();
    expect(JSON.stringify(Object.fromEntries(rawMap.entries()))).not.toContain(
      'sk-must-not-linger',
    );
    expect((await store.getCredential('gemini'))?.apiKey).toBe(
      'sk-must-not-linger',
    );

    await store.setMode('convenience', {
      explicitOptIn: true,
      preserveCredentials: true,
    });
    expect(rawMap.get(VAULT_CIPHERTEXT_KEY)).toBeNull();

    await store.setMode('vault', {
      passphrase: 'atomic-vault-pass',
      preserveCredentials: true,
    });
    expect((await store.getStatus()).mode).toBe('vault');
    expect(rawMap.get(VAULT_CONVENIENCE_KEY)).toBeNull();
    expect(JSON.stringify(Object.fromEntries(rawMap.entries()))).not.toContain(
      'sk-must-not-linger',
    );
    await store.lock();
    await store.unlock('atomic-vault-pass');
    expect((await store.getCredential('gemini'))?.apiKey).toBe(
      'sk-must-not-linger',
    );
  });

  it('preserves VAULT_CIPHERTEXT_KEY when local.set(VAULT_META_KEY) fails during vault -> session or vault -> convenience', async () => {
    vi.spyOn(fakeBrowser.storage.local, 'setAccessLevel').mockResolvedValue(
      undefined,
    );
    const store = new VaultStore();
    await store.initializeVault('vault-keep-pass');
    await store.setCredential({
      providerId: 'openai-responses',
      apiKey: 'sk-vault-survives',
    });

    const originalSet = fakeBrowser.storage.local.set.bind(
      fakeBrowser.storage.local,
    );
    const localSetSpy = vi
      .spyOn(fakeBrowser.storage.local, 'set')
      .mockImplementation(async (items) => {
        if (Object.hasOwn(items, VAULT_META_KEY)) {
          throw new Error('meta write rejected');
        }
        return originalSet(items);
      });

    await expect(
      store.setMode('session', { preserveCredentials: true }),
    ).rejects.toThrow('meta write rejected');

    await expect(
      store.setMode('convenience', {
        explicitOptIn: true,
        preserveCredentials: true,
      }),
    ).rejects.toThrow('meta write rejected');

    localSetSpy.mockRestore();

    expect((await store.getStatus()).mode).toBe('vault');
    const localDump = await fakeBrowser.storage.local.get(null);
    expect(localDump[VAULT_CIPHERTEXT_KEY]).toBeDefined();
    expect(localDump[VAULT_CONVENIENCE_KEY]).toBeUndefined();

    await store.lock();
    await store.unlock('vault-keep-pass');
    expect((await store.getCredential('openai-responses'))?.apiKey).toBe(
      'sk-vault-survives',
    );
  });

  it('serializes concurrent VaultStore instances so delayed convenience writes never reintroduce VAULT_CONVENIENCE_KEY after setMode', async () => {
    vi.spyOn(fakeBrowser.storage.local, 'setAccessLevel').mockResolvedValue(
      undefined,
    );
    const originalSet = fakeBrowser.storage.local.set.bind(
      fakeBrowser.storage.local,
    );

    const sharedLocal = {
      get: fakeBrowser.storage.local.get.bind(fakeBrowser.storage.local),
      set: async (items: Record<string, unknown>) => {
        if (
          Object.hasOwn(items, VAULT_CONVENIENCE_KEY) &&
          items[VAULT_CONVENIENCE_KEY] !== null
        ) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        return originalSet(items);
      },
      remove: fakeBrowser.storage.local.remove.bind(fakeBrowser.storage.local),
      setAccessLevel: fakeBrowser.storage.local.setAccessLevel.bind(
        fakeBrowser.storage.local,
      ),
    };

    const storeA = new VaultStore({
      localStorage: sharedLocal,
      sessionStorage: fakeBrowser.storage.session,
    });
    const storeB = new VaultStore({
      localStorage: sharedLocal,
      sessionStorage: fakeBrowser.storage.session,
    });

    // 1. Delayed convenience write racing setMode('session')
    await storeA.setMode('convenience', { explicitOptIn: true });
    const writeToSession = storeA.setCredential({
      providerId: 'openai-responses',
      apiKey: 'sk-race-session',
    });
    await Promise.resolve();
    const switchToSession = storeB.setMode('session', {
      preserveCredentials: true,
    });
    await Promise.all([writeToSession, switchToSession]);

    expect((await storeB.getStatus()).mode).toBe('session');
    let localDump = await fakeBrowser.storage.local.get(null);
    expect(localDump[VAULT_CONVENIENCE_KEY]).toBeUndefined();
    expect((await storeB.getCredential('openai-responses'))?.apiKey).toBe(
      'sk-race-session',
    );

    // 2. Delayed convenience write racing setMode('vault')
    await storeA.setMode('convenience', {
      explicitOptIn: true,
      preserveCredentials: true,
    });
    const writeToVault = storeA.setCredential({
      providerId: 'anthropic',
      apiKey: 'sk-race-vault',
    });
    await Promise.resolve();
    const switchToVault = storeB.setMode('vault', {
      passphrase: 'race-vault-pass',
      preserveCredentials: true,
    });
    await Promise.all([writeToVault, switchToVault]);

    expect((await storeB.getStatus()).mode).toBe('vault');
    localDump = await fakeBrowser.storage.local.get(null);
    expect(localDump[VAULT_CONVENIENCE_KEY]).toBeUndefined();
    expect(localDump[VAULT_CIPHERTEXT_KEY]).toBeDefined();

    await storeB.lock();
    await storeB.unlock('race-vault-pass');
    expect((await storeB.getCredential('anthropic'))?.apiKey).toBe(
      'sk-race-vault',
    );

    // 3. setMode('vault') starting first while convenience setCredential queues behind it
    await storeA.setMode('convenience', {
      explicitOptIn: true,
      preserveCredentials: true,
    });
    const firstSwitch = storeB.setMode('vault', {
      passphrase: 'race-vault-pass-2',
      preserveCredentials: true,
    });
    await Promise.resolve();
    const queuedWrite = storeA.setCredential({
      providerId: 'gemini',
      apiKey: 'AIza-queued-blocked',
    });

    const [switchResult, writeResult] = await Promise.allSettled([
      firstSwitch,
      queuedWrite,
    ]);
    expect(switchResult.status).toBe('fulfilled');
    expect(writeResult.status).toBe('rejected');
    if (writeResult.status === 'rejected') {
      expect(writeResult.reason).toBeInstanceOf(VaultReauthRequiredError);
    }
    localDump = await fakeBrowser.storage.local.get(null);
    expect(localDump[VAULT_CONVENIENCE_KEY]).toBeUndefined();
    expect(JSON.stringify(localDump)).not.toContain('AIza-queued-blocked');
  });

  it('does not leak plaintext into storage.session when locked-vault setMode(convenience) fails preflight', async () => {
    vi.spyOn(fakeBrowser.storage.local, 'setAccessLevel').mockRejectedValue(
      new Error('TRUSTED_CONTEXTS rejected'),
    );

    const store = new VaultStore();
    await store.initializeVault('locked-leak-pass');
    await store.setCredential({
      providerId: 'openai-responses',
      apiKey: 'sk-never-leak-to-session',
    });
    await store.lock();

    const beforeCiphertext =
      await fakeBrowser.storage.local.get(VAULT_CIPHERTEXT_KEY);

    await expect(
      store.setMode('convenience', {
        explicitOptIn: true,
        preserveCredentials: true,
        passphrase: 'locked-leak-pass',
      }),
    ).rejects.toBeInstanceOf(VaultLocalAccessLevelError);

    const sessionDump = await fakeBrowser.storage.session.get(null);
    expect(sessionDump[VAULT_SESSION_KEY]).toBeUndefined();
    expect(JSON.stringify(sessionDump)).not.toContain(
      'sk-never-leak-to-session',
    );

    const localDump = await fakeBrowser.storage.local.get(null);
    expect(localDump[VAULT_CONVENIENCE_KEY]).toBeUndefined();
    expect(localDump[VAULT_CIPHERTEXT_KEY]).toEqual(
      beforeCiphertext[VAULT_CIPHERTEXT_KEY],
    );
    expect(localDump[VAULT_META_KEY]).toMatchObject({ mode: 'vault' });

    const status = await store.getStatus();
    expect(status.locked).toBe(true);
  });

  it('rolls back storage.session when local.set fails during locked vault -> session or locked vault -> vault', async () => {
    const store = new VaultStore();
    await store.initializeVault('locked-rollback-pass');
    await store.setCredential({
      providerId: 'openai-responses',
      apiKey: 'sk-must-not-remain-in-session',
    });
    await store.lock();

    const beforeCiphertext =
      await fakeBrowser.storage.local.get(VAULT_CIPHERTEXT_KEY);

    const originalSet = fakeBrowser.storage.local.set.bind(
      fakeBrowser.storage.local,
    );
    const localSetSpy = vi
      .spyOn(fakeBrowser.storage.local, 'set')
      .mockImplementation(async (items) => {
        if (Object.hasOwn(items, VAULT_META_KEY)) {
          throw new Error('local.set failed');
        }
        return originalSet(items);
      });

    await expect(
      store.setMode('session', {
        preserveCredentials: true,
        passphrase: 'locked-rollback-pass',
      }),
    ).rejects.toThrow('local.set failed');

    expect((await store.getStatus()).locked).toBe(true);
    let sessionDump = await fakeBrowser.storage.session.get(null);
    expect(sessionDump[VAULT_SESSION_KEY]).toBeUndefined();
    expect(JSON.stringify(sessionDump)).not.toContain(
      'sk-must-not-remain-in-session',
    );

    await expect(
      store.setMode('vault', {
        preserveCredentials: true,
        passphrase: 'locked-rollback-pass',
      }),
    ).rejects.toThrow('local.set failed');

    expect((await store.getStatus()).locked).toBe(true);
    sessionDump = await fakeBrowser.storage.session.get(null);
    expect(sessionDump[VAULT_SESSION_KEY]).toBeUndefined();
    expect(JSON.stringify(sessionDump)).not.toContain(
      'sk-must-not-remain-in-session',
    );

    localSetSpy.mockRestore();

    const afterLocal = await fakeBrowser.storage.local.get([
      VAULT_CIPHERTEXT_KEY,
      VAULT_META_KEY,
    ]);
    expect(afterLocal[VAULT_CIPHERTEXT_KEY]).toEqual(
      beforeCiphertext[VAULT_CIPHERTEXT_KEY],
    );
    expect(afterLocal[VAULT_META_KEY]).toMatchObject({ mode: 'vault' });
  });

  it('never touches storage.session on failed locked vault -> vault and handles session.remove double-faults on locked vault -> session', async () => {
    const store = new VaultStore();
    await store.initializeVault('double-fault-pass');
    await store.setCredential({
      providerId: 'openai-responses',
      apiKey: 'sk-double-fault-secret',
    });
    await store.lock();

    const originalLocalSet = fakeBrowser.storage.local.set.bind(
      fakeBrowser.storage.local,
    );
    const localSetSpy = vi
      .spyOn(fakeBrowser.storage.local, 'set')
      .mockImplementation(async (items) => {
        if (Object.hasOwn(items, VAULT_META_KEY)) {
          throw new Error('local.set failed');
        }
        return originalLocalSet(items);
      });
    const sessionRemoveSpy = vi
      .spyOn(fakeBrowser.storage.session, 'remove')
      .mockRejectedValue(new Error('session.remove failed'));
    const sessionSetSpy = vi.spyOn(fakeBrowser.storage.session, 'set');

    // 1. Locked vault -> vault with simultaneous local.set + session.remove failure never touches session
    await expect(
      store.setMode('vault', {
        preserveCredentials: true,
        passphrase: 'double-fault-pass',
      }),
    ).rejects.toThrow('local.set failed');
    expect(sessionSetSpy).not.toHaveBeenCalled();
    expect((await store.getStatus()).locked).toBe(true);
    expect(
      (await fakeBrowser.storage.session.get(null))[VAULT_SESSION_KEY],
    ).toBeUndefined();

    // 2. Locked vault -> session with local.set + session.remove failing falls back to null-wipe keeping locked=true
    await expect(
      store.setMode('session', {
        preserveCredentials: true,
        passphrase: 'double-fault-pass',
      }),
    ).rejects.toThrow('local.set failed');
    expect((await store.getStatus()).locked).toBe(true);
    expect(sessionSetSpy).toHaveBeenCalledWith({ [VAULT_SESSION_KEY]: null });
    const afterFallback = await fakeBrowser.storage.session.get(null);
    expect(afterFallback[VAULT_SESSION_KEY] ?? null).toBeNull();
    expect(JSON.stringify(afterFallback)).not.toContain(
      'sk-double-fault-secret',
    );
    await expect(
      store.getCredential('openai-responses'),
    ).rejects.toBeInstanceOf(VaultLockedError);

    // 3. Locked vault -> session where BOTH session.remove AND fallback session.set(null) reject throws explicit combined error
    sessionSetSpy.mockRestore();
    const rawSessionSet = fakeBrowser.storage.session.set.bind(
      fakeBrowser.storage.session,
    );
    const doubleFaultSessionSetSpy = vi
      .spyOn(fakeBrowser.storage.session, 'set')
      .mockImplementation(async (items) => {
        if ((items as Record<string, unknown>)[VAULT_SESSION_KEY] === null) {
          throw new Error('session.set(null) failed');
        }
        return rawSessionSet(items);
      });

    await expect(
      store.setMode('session', {
        preserveCredentials: true,
        passphrase: 'double-fault-pass',
      }),
    ).rejects.toThrow(/local\.set failed.*session\.set\(null\) failed/);

    localSetSpy.mockRestore();
    sessionRemoveSpy.mockRestore();
    doubleFaultSessionSetSpy.mockRestore();
  });

  it('notifies onStatusChanged subscribers and unsubscribes cleanly', async () => {
    const store = new VaultStore();
    const listener = vi.fn();
    const unsubscribe = store.onStatusChanged(listener);

    await store.initializeVault('status-watch-pass');
    expect(listener).toHaveBeenCalled();

    const countAfterInit = listener.mock.calls.length;
    await store.lock();
    expect(listener.mock.calls.length).toBeGreaterThan(countAfterInit);

    const countAfterLock = listener.mock.calls.length;
    unsubscribe();
    await store.unlock('status-watch-pass');
    expect(listener.mock.calls.length).toBe(countAfterLock);
  });

  it('keeps touchAutoLock lock-safe against concurrent lock()', async () => {
    const store = new VaultStore();
    await store.setAutoLockMinutes(10);
    await store.initializeVault('locksafe-pass');

    await Promise.all([store.touchAutoLock(), store.lock()]);

    const status = await store.getStatus();
    expect(status.locked).toBe(true);
    const alarm = await fakeBrowser.alarms.get(VAULT_AUTOLOCK_ALARM);
    expect(alarm).toBeUndefined();
  });

  it('guards against prototype-pollution providerIds', async () => {
    const store = new VaultStore();
    await store.setMode('session');
    await expect(
      store.setCredential({ providerId: '__proto__', apiKey: 'bad' }),
    ).rejects.toThrow();
    await expect(
      store.setCredential({ providerId: 'constructor', apiKey: 'bad' }),
    ).rejects.toThrow();
  });
});
