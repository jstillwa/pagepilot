import { type Browser, browser } from 'wxt/browser';
import {
  decryptJsonWithKey,
  decryptVaultJson,
  decryptWithKey,
  deriveVaultKey,
  type EncryptedVaultEnvelope,
  encryptVaultJson,
  encryptWithKey,
  generateSalt,
  PBKDF2_ITERATIONS,
  parseEncryptedEnvelope,
} from './crypto';

export type VaultMode = 'vault' | 'session' | 'convenience';

export const DEFAULT_AUTOLOCK_MINUTES = 30;
export const VAULT_AUTOLOCK_ALARM = 'byok-vault-autolock';
export const VAULT_WRITE_LOCK_NAME = 'byok_vault_write_lock';

const storageWriteTails = new WeakMap<object, Promise<void>>();

export const VAULT_META_KEY = 'byok_vault_meta';
export const VAULT_CIPHERTEXT_KEY = 'byok_vault_ciphertext';
export const VAULT_CONVENIENCE_KEY = 'byok_vault_convenience_data';
export const VAULT_SESSION_KEY = 'byok_vault_session_data';

export interface ProviderCredential {
  providerId: string;
  apiKey: string;
  baseUrl?: string;
  organizationId?: string;
  headers?: Record<string, string>;
  updatedAt: number;
}

export interface VaultData {
  credentials: Record<string, ProviderCredential>;
}

export interface VaultMetadata {
  mode: VaultMode;
  autoLockMinutes: number;
  updatedAt: number;
  allowUnrestrictedLocalStorage?: boolean;
}

export interface VaultStatus {
  mode: VaultMode;
  initialized: boolean;
  locked: boolean;
  autoLockMinutes: number;
  providerIds: string[];
}

export interface ConvenienceModeOptions {
  explicitOptIn: boolean;
  allowUnrestrictedLocalStorage?: boolean;
  preserveCredentials?: boolean;
  passphrase?: string;
}

export interface SetModeOptions {
  explicitOptIn?: boolean;
  allowUnrestrictedLocalStorage?: boolean;
  passphrase?: string;
  preserveCredentials?: boolean;
}

export class VaultLockedError extends Error {
  readonly code = 'VAULT_LOCKED' as const;

  constructor(
    message = 'Vault is locked. Unlock it before accessing credentials.',
  ) {
    super(message);
    this.name = 'VaultLockedError';
  }
}

export class VaultUninitializedError extends Error {
  readonly code = 'VAULT_UNINITIALIZED' as const;

  constructor(message = 'Vault is not initialized. Set a passphrase first.') {
    super(message);
    this.name = 'VaultUninitializedError';
  }
}

export class VaultReauthRequiredError extends Error {
  readonly code = 'VAULT_REAUTH_REQUIRED' as const;

  constructor(
    message = 'Vault passphrase re-entry is required to persist credential changes.',
  ) {
    super(message);
    this.name = 'VaultReauthRequiredError';
  }
}

export class VaultOptInRequiredError extends Error {
  readonly code = 'VAULT_OPT_IN_REQUIRED' as const;

  constructor(
    message = 'Unencrypted convenience mode requires explicit user opt-in.',
  ) {
    super(message);
    this.name = 'VaultOptInRequiredError';
  }
}

export class VaultLocalAccessLevelError extends Error {
  readonly code = 'VAULT_LOCAL_ACCESS_LEVEL_ERROR' as const;

  constructor(
    message = 'Cannot enable unencrypted convenience mode without TRUSTED_CONTEXTS local storage access.',
  ) {
    super(message);
    this.name = 'VaultLocalAccessLevelError';
  }
}

export interface StorageAreaLike {
  get(
    keys?: string | string[] | Record<string, unknown> | null,
  ): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
  setAccessLevel?: (accessOptions: {
    accessLevel: 'TRUSTED_CONTEXTS' | 'TRUSTED_AND_UNTRUSTED_CONTEXTS';
  }) => Promise<void>;
}

export interface AlarmsLike {
  create(
    name: string,
    alarmInfo: { delayInMinutes: number },
  ): Promise<void> | void;
  clear(name: string): Promise<boolean>;
  onAlarm: {
    addListener(callback: (alarm: Browser.alarms.Alarm) => void): void;
    removeListener(callback: (alarm: Browser.alarms.Alarm) => void): void;
  };
}

export interface VaultStoreDependencies {
  localStorage?: StorageAreaLike;
  sessionStorage?: StorageAreaLike;
  alarms?: AlarmsLike;
}

interface ActiveKeyContext {
  key: CryptoKey;
  salt: Uint8Array<ArrayBuffer>;
  iterations: number;
}

function createEmptyVaultData(): VaultData {
  return { credentials: {} };
}

function isVaultData(value: unknown): value is VaultData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    !!record.credentials &&
    typeof record.credentials === 'object' &&
    !Array.isArray(record.credentials)
  );
}

function parseVaultMetadata(raw: unknown): VaultMetadata {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      mode: 'vault',
      autoLockMinutes: DEFAULT_AUTOLOCK_MINUTES,
      updatedAt: 0,
    };
  }
  const record = raw as Record<string, unknown>;
  const mode: VaultMode =
    record.mode === 'vault' ||
    record.mode === 'session' ||
    record.mode === 'convenience'
      ? record.mode
      : 'vault';
  const autoLockMinutes =
    typeof record.autoLockMinutes === 'number' &&
    Number.isFinite(record.autoLockMinutes) &&
    record.autoLockMinutes >= 0
      ? record.autoLockMinutes
      : DEFAULT_AUTOLOCK_MINUTES;
  const updatedAt =
    typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
      ? record.updatedAt
      : 0;
  const allowUnrestrictedLocalStorage =
    record.allowUnrestrictedLocalStorage === true ? true : undefined;

  return {
    mode,
    autoLockMinutes,
    updatedAt,
    ...(allowUnrestrictedLocalStorage ? { allowUnrestrictedLocalStorage } : {}),
  };
}

function cloneCredential(cred: ProviderCredential): ProviderCredential {
  return {
    providerId: cred.providerId,
    apiKey: cred.apiKey,
    ...(cred.baseUrl !== undefined ? { baseUrl: cred.baseUrl } : {}),
    ...(cred.organizationId !== undefined
      ? { organizationId: cred.organizationId }
      : {}),
    ...(cred.headers !== undefined ? { headers: { ...cred.headers } } : {}),
    updatedAt: cred.updatedAt,
  };
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function assertSafeProviderId(providerId: string): void {
  if (
    typeof providerId !== 'string' ||
    providerId.length === 0 ||
    FORBIDDEN_KEYS.has(providerId)
  ) {
    throw new Error('Invalid providerId.');
  }
}

function cloneVaultData(data: VaultData): VaultData {
  const credentials: Record<string, ProviderCredential> = {};
  for (const [id, cred] of Object.entries(data.credentials)) {
    if (!FORBIDDEN_KEYS.has(id) && cred && typeof cred === 'object') {
      credentials[id] = cloneCredential(cred);
    }
  }
  return { credentials };
}

async function applyTrustedContextsAccessLevel(
  area: Pick<StorageAreaLike, 'setAccessLevel'> | undefined,
): Promise<boolean> {
  if (!area || typeof area.setAccessLevel !== 'function') {
    return false;
  }
  try {
    await area.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    return true;
  } catch {
    return false;
  }
}

async function ensureLocalConvenienceAccessLevel(
  area: Pick<StorageAreaLike, 'setAccessLevel'>,
  allowUnrestrictedLocalStorage?: boolean,
): Promise<void> {
  if (typeof area.setAccessLevel === 'function') {
    try {
      await area.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
      return;
    } catch {
      throw new VaultLocalAccessLevelError(
        'Failed to restrict storage.local to TRUSTED_CONTEXTS; refusing unencrypted convenience mode.',
      );
    }
  }

  if (allowUnrestrictedLocalStorage !== true) {
    throw new VaultLocalAccessLevelError(
      'storage.local.setAccessLevel is unavailable in this browser; explicit allowUnrestrictedLocalStorage consent is required because storage.local is readable by content scripts.',
    );
  }
}

export class VaultStore {
  private readonly local: StorageAreaLike;
  private readonly session: StorageAreaLike;
  private readonly alarms: AlarmsLike;
  private readonly usesDefaultBrowserStorage: boolean;

  private activeKeyContext: ActiveKeyContext | null = null;
  private alarmListener: ((alarm: Browser.alarms.Alarm) => void) | null = null;

  constructor(deps: VaultStoreDependencies = {}) {
    this.usesDefaultBrowserStorage =
      deps.localStorage === undefined && deps.sessionStorage === undefined;
    this.local = deps.localStorage ?? browser.storage.local;
    this.session = deps.sessionStorage ?? browser.storage.session;
    this.alarms = deps.alarms ?? browser.alarms;
  }

  private async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = storageWriteTails.get(this.local) ?? Promise.resolve();
    let releaseTail!: () => void;
    const currentTail = new Promise<void>((resolve) => {
      releaseTail = resolve;
    });
    storageWriteTails.set(this.local, currentTail);

    await previous;
    try {
      const lockManager = this.usesDefaultBrowserStorage
        ? globalThis.navigator?.locks
        : undefined;
      if (lockManager && typeof lockManager.request === 'function') {
        return await lockManager.request(VAULT_WRITE_LOCK_NAME, fn);
      }
      return await fn();
    } finally {
      releaseTail();
    }
  }

  private async readMetadata(): Promise<VaultMetadata> {
    const result = await this.local.get(VAULT_META_KEY);
    return parseVaultMetadata(result[VAULT_META_KEY]);
  }

  private async writeMetadata(meta: VaultMetadata): Promise<void> {
    await this.local.set({ [VAULT_META_KEY]: meta });
  }

  private async readSessionData(): Promise<VaultData | null> {
    const result = await this.session.get(VAULT_SESSION_KEY);
    const raw = result[VAULT_SESSION_KEY];
    return isVaultData(raw) ? cloneVaultData(raw) : null;
  }

  private async writeSessionData(data: VaultData): Promise<void> {
    await applyTrustedContextsAccessLevel(this.session);
    await this.session.set({ [VAULT_SESSION_KEY]: cloneVaultData(data) });
  }

  private async clearSessionData(): Promise<void> {
    await this.session.remove(VAULT_SESSION_KEY);
  }

  private async readConvenienceData(): Promise<VaultData | null> {
    const result = await this.local.get(VAULT_CONVENIENCE_KEY);
    const raw = result[VAULT_CONVENIENCE_KEY];
    return isVaultData(raw) ? cloneVaultData(raw) : null;
  }

  private async writeConvenienceData(
    data: VaultData,
    allowUnrestrictedLocalStorage?: boolean,
  ): Promise<void> {
    await ensureLocalConvenienceAccessLevel(
      this.local,
      allowUnrestrictedLocalStorage,
    );
    await this.local.set({ [VAULT_CONVENIENCE_KEY]: cloneVaultData(data) });
  }

  private async readCiphertext(): Promise<EncryptedVaultEnvelope | null> {
    const result = await this.local.get(VAULT_CIPHERTEXT_KEY);
    const raw = result[VAULT_CIPHERTEXT_KEY];
    if (!raw) {
      return null;
    }
    return raw as EncryptedVaultEnvelope;
  }

  private async scheduleAutoLock(autoLockMinutes: number): Promise<void> {
    await this.alarms.clear(VAULT_AUTOLOCK_ALARM);
    if (autoLockMinutes > 0) {
      await this.alarms.create(VAULT_AUTOLOCK_ALARM, {
        delayInMinutes: autoLockMinutes,
      });
    }
  }

  registerAutoLockListener(): () => void {
    if (!this.alarmListener) {
      this.alarmListener = (alarm) => {
        if (alarm.name === VAULT_AUTOLOCK_ALARM) {
          void this.lock();
        }
      };
      this.alarms.onAlarm.addListener(this.alarmListener);
    }
    return () => {
      this.disposeAutoLockListener();
    };
  }

  disposeAutoLockListener(): void {
    if (this.alarmListener) {
      this.alarms.onAlarm.removeListener(this.alarmListener);
      this.alarmListener = null;
    }
  }

  async handleAlarm(
    alarm: Pick<Browser.alarms.Alarm, 'name'>,
  ): Promise<boolean> {
    if (alarm.name !== VAULT_AUTOLOCK_ALARM) {
      return false;
    }
    await this.lock();
    return true;
  }

  async getStatus(): Promise<VaultStatus> {
    const meta = await this.readMetadata();

    if (meta.mode === 'convenience') {
      const data = (await this.readConvenienceData()) ?? createEmptyVaultData();
      return {
        mode: 'convenience',
        initialized: true,
        locked: false,
        autoLockMinutes: meta.autoLockMinutes,
        providerIds: Object.keys(data.credentials),
      };
    }

    const sessionData = await this.readSessionData();
    if (meta.mode === 'session') {
      return {
        mode: 'session',
        initialized: true,
        locked: sessionData === null,
        autoLockMinutes: meta.autoLockMinutes,
        providerIds: sessionData ? Object.keys(sessionData.credentials) : [],
      };
    }

    const ciphertext = await this.readCiphertext();
    return {
      mode: 'vault',
      initialized: ciphertext !== null,
      locked: sessionData === null,
      autoLockMinutes: meta.autoLockMinutes,
      providerIds: sessionData ? Object.keys(sessionData.credentials) : [],
    };
  }

  async initializeVault(
    passphrase: string,
    initialData: VaultData = createEmptyVaultData(),
  ): Promise<void> {
    return this.withWriteLock(() =>
      this.initializeVaultInternal(passphrase, initialData),
    );
  }

  private async initializeVaultInternal(
    passphrase: string,
    initialData: VaultData = createEmptyVaultData(),
  ): Promise<void> {
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      throw new Error('Passphrase must not be empty.');
    }
    const meta = await this.readMetadata();
    const normalized = cloneVaultData(initialData);
    const salt = generateSalt();
    const key = await deriveVaultKey(passphrase, salt, PBKDF2_ITERATIONS);
    const envelope = await encryptWithKey(
      JSON.stringify(normalized),
      key,
      salt,
      PBKDF2_ITERATIONS,
    );

    await this.writeSessionData(normalized);
    await this.local.set({
      [VAULT_CIPHERTEXT_KEY]: envelope,
      [VAULT_CONVENIENCE_KEY]: null,
      [VAULT_META_KEY]: {
        mode: 'vault',
        autoLockMinutes: meta.autoLockMinutes,
        updatedAt: Date.now(),
      } satisfies VaultMetadata,
    });
    this.activeKeyContext = {
      key,
      salt,
      iterations: PBKDF2_ITERATIONS,
    };
    try {
      await this.local.remove(VAULT_CONVENIENCE_KEY);
    } catch {
      // VAULT_CONVENIENCE_KEY was already wiped to null atomically above.
    }
    await this.scheduleAutoLock(meta.autoLockMinutes);
  }

  async unlock(passphrase: string): Promise<VaultData> {
    return this.withWriteLock(() => this.unlockInternal(passphrase));
  }

  private async unlockInternal(passphrase: string): Promise<VaultData> {
    const meta = await this.readMetadata();
    if (meta.mode === 'convenience') {
      return (await this.readConvenienceData()) ?? createEmptyVaultData();
    }
    if (meta.mode === 'session') {
      const existing = await this.readSessionData();
      if (existing) {
        await this.scheduleAutoLock(meta.autoLockMinutes);
        return existing;
      }
      const empty = createEmptyVaultData();
      await this.writeSessionData(empty);
      await this.scheduleAutoLock(meta.autoLockMinutes);
      return empty;
    }

    const ciphertext = await this.readCiphertext();
    if (!ciphertext) {
      throw new VaultUninitializedError();
    }

    const parsed = parseEncryptedEnvelope(ciphertext);
    const key = await deriveVaultKey(
      passphrase,
      parsed.salt,
      parsed.iterations,
    );
    const data = await decryptJsonWithKey<VaultData>(ciphertext, key);
    const normalized = isVaultData(data)
      ? cloneVaultData(data)
      : createEmptyVaultData();

    this.activeKeyContext = {
      key,
      salt: parsed.salt,
      iterations: parsed.iterations,
    };

    await this.writeSessionData(normalized);
    await this.scheduleAutoLock(meta.autoLockMinutes);
    return normalized;
  }

  async lock(): Promise<void> {
    return this.withWriteLock(async () => {
      this.activeKeyContext = null;
      await this.clearSessionData();
      await this.alarms.clear(VAULT_AUTOLOCK_ALARM);
    });
  }

  async touchAutoLock(): Promise<void> {
    const meta = await this.readMetadata();
    if (meta.mode === 'convenience') {
      return;
    }
    const sessionData = await this.readSessionData();
    if (sessionData !== null) {
      await this.scheduleAutoLock(meta.autoLockMinutes);
    }
  }

  async setAutoLockMinutes(minutes: number): Promise<void> {
    return this.withWriteLock(async () => {
      if (!Number.isFinite(minutes) || minutes < 0) {
        throw new Error(
          'Auto-lock minutes must be a non-negative finite number.',
        );
      }
      const meta = await this.readMetadata();
      await this.writeMetadata({
        mode: meta.mode,
        autoLockMinutes: minutes,
        updatedAt: Date.now(),
        ...(meta.allowUnrestrictedLocalStorage
          ? { allowUnrestrictedLocalStorage: true }
          : {}),
      });
      const sessionData = await this.readSessionData();
      if (sessionData !== null && meta.mode !== 'convenience') {
        await this.scheduleAutoLock(minutes);
      }
    });
  }

  async setMode(mode: VaultMode, options: SetModeOptions = {}): Promise<void> {
    return this.withWriteLock(async () => {
      if (mode === 'convenience' && options.explicitOptIn !== true) {
        throw new VaultOptInRequiredError();
      }
      if (mode === 'vault' && !options.passphrase) {
        throw new Error(
          'Switching to passphrase-locked vault mode requires a passphrase.',
        );
      }

      const meta = await this.readMetadata();
      const preserve = options.preserveCredentials ?? false;

      let currentData = createEmptyVaultData();
      if (preserve) {
        if (meta.mode === 'convenience') {
          currentData =
            (await this.readConvenienceData()) ?? createEmptyVaultData();
        } else {
          const sessionData = await this.readSessionData();
          if (sessionData) {
            currentData = sessionData;
          } else if (meta.mode === 'vault') {
            const ciphertext = await this.readCiphertext();
            if (ciphertext) {
              if (!options.passphrase) {
                throw new VaultLockedError();
              }
              currentData = await this.unlockInternal(options.passphrase);
            }
          }
        }
      }

      if (mode === 'convenience') {
        await ensureLocalConvenienceAccessLevel(
          this.local,
          options.allowUnrestrictedLocalStorage,
        );
        await this.local.set({
          [VAULT_CONVENIENCE_KEY]: cloneVaultData(currentData),
          [VAULT_CIPHERTEXT_KEY]: null,
          [VAULT_META_KEY]: {
            mode: 'convenience',
            autoLockMinutes: meta.autoLockMinutes,
            updatedAt: Date.now(),
            ...(options.allowUnrestrictedLocalStorage === true
              ? { allowUnrestrictedLocalStorage: true }
              : {}),
          } satisfies VaultMetadata,
        });
        this.activeKeyContext = null;
        try {
          await this.local.remove(VAULT_CIPHERTEXT_KEY);
        } catch {
          // VAULT_CIPHERTEXT_KEY was already wiped to null atomically above.
        }
        await this.clearSessionData();
        await this.alarms.clear(VAULT_AUTOLOCK_ALARM);
        return;
      }

      if (mode === 'session') {
        await this.writeSessionData(currentData);
        await this.local.set({
          [VAULT_CIPHERTEXT_KEY]: null,
          [VAULT_CONVENIENCE_KEY]: null,
          [VAULT_META_KEY]: {
            mode: 'session',
            autoLockMinutes: meta.autoLockMinutes,
            updatedAt: Date.now(),
          } satisfies VaultMetadata,
        });
        this.activeKeyContext = null;
        try {
          await this.local.remove([
            VAULT_CIPHERTEXT_KEY,
            VAULT_CONVENIENCE_KEY,
          ]);
        } catch {
          // Retired keys were already wiped to null atomically above.
        }
        await this.scheduleAutoLock(meta.autoLockMinutes);
        return;
      }

      await this.initializeVaultInternal(
        options.passphrase as string,
        currentData,
      );
    });
  }

  async changePassphrase(
    currentPassphrase: string,
    newPassphrase: string,
  ): Promise<void> {
    return this.withWriteLock(async () => {
      if (typeof newPassphrase !== 'string' || newPassphrase.length === 0) {
        throw new Error('New passphrase must not be empty.');
      }
      const meta = await this.readMetadata();
      if (meta.mode !== 'vault') {
        throw new Error('Passphrase changes are only supported in vault mode.');
      }
      const ciphertext = await this.readCiphertext();
      if (!ciphertext) {
        throw new VaultUninitializedError();
      }
      const data = await decryptVaultJson<VaultData>(
        ciphertext,
        currentPassphrase,
      );
      const normalized = isVaultData(data)
        ? cloneVaultData(data)
        : createEmptyVaultData();
      await this.initializeVaultInternal(newPassphrase, normalized);
    });
  }

  private async readUnlockedData(): Promise<{
    mode: VaultMode;
    data: VaultData;
  }> {
    const meta = await this.readMetadata();
    if (meta.mode === 'convenience') {
      return {
        mode: 'convenience',
        data: (await this.readConvenienceData()) ?? createEmptyVaultData(),
      };
    }

    const sessionData = await this.readSessionData();
    if (meta.mode === 'session') {
      return {
        mode: 'session',
        data: sessionData ?? createEmptyVaultData(),
      };
    }

    const ciphertext = await this.readCiphertext();
    if (!ciphertext) {
      throw new VaultUninitializedError();
    }
    if (!sessionData) {
      throw new VaultLockedError();
    }
    return { mode: 'vault', data: sessionData };
  }

  private async persistVaultData(
    data: VaultData,
    passphrase?: string,
  ): Promise<void> {
    // Re-read authoritative metadata inside the write lock immediately before persisting.
    const meta = await this.readMetadata();

    if (meta.mode === 'convenience') {
      await this.writeConvenienceData(data, meta.allowUnrestrictedLocalStorage);
      return;
    }

    if (meta.mode === 'session') {
      await this.writeSessionData(data);
      await this.scheduleAutoLock(meta.autoLockMinutes);
      return;
    }

    let envelope: EncryptedVaultEnvelope;
    if (passphrase) {
      const existingCiphertext = await this.readCiphertext();
      if (existingCiphertext) {
        const parsed = parseEncryptedEnvelope(existingCiphertext);
        const key = await deriveVaultKey(
          passphrase,
          parsed.salt,
          parsed.iterations,
        );
        // Verify supplied passphrase matches the existing vault before overwriting it.
        await decryptWithKey(existingCiphertext, key);
        envelope = await encryptWithKey(
          JSON.stringify(data),
          key,
          parsed.salt,
          parsed.iterations,
        );
        this.activeKeyContext = {
          key,
          salt: parsed.salt,
          iterations: parsed.iterations,
        };
      } else {
        const salt = generateSalt();
        const key = await deriveVaultKey(passphrase, salt, PBKDF2_ITERATIONS);
        envelope = await encryptWithKey(
          JSON.stringify(data),
          key,
          salt,
          PBKDF2_ITERATIONS,
        );
        this.activeKeyContext = {
          key,
          salt,
          iterations: PBKDF2_ITERATIONS,
        };
      }
    } else if (this.activeKeyContext) {
      envelope = await encryptWithKey(
        JSON.stringify(data),
        this.activeKeyContext.key,
        this.activeKeyContext.salt,
        this.activeKeyContext.iterations,
      );
    } else {
      throw new VaultReauthRequiredError();
    }

    await this.local.set({ [VAULT_CIPHERTEXT_KEY]: envelope });
    await this.writeSessionData(data);
    await this.scheduleAutoLock(meta.autoLockMinutes);
  }

  async getCredential(providerId: string): Promise<ProviderCredential | null> {
    assertSafeProviderId(providerId);
    const { mode, data } = await this.readUnlockedData();
    if (mode !== 'convenience') {
      await this.touchAutoLock();
    }
    if (!Object.hasOwn(data.credentials, providerId)) {
      return null;
    }
    const found = data.credentials[providerId];
    return found ? cloneCredential(found) : null;
  }

  async listCredentials(): Promise<ProviderCredential[]> {
    const { mode, data } = await this.readUnlockedData();
    if (mode !== 'convenience') {
      await this.touchAutoLock();
    }
    return Object.values(data.credentials).map(cloneCredential);
  }

  async setCredential(
    credential: Omit<ProviderCredential, 'updatedAt'> & { updatedAt?: number },
    options: { passphrase?: string } = {},
  ): Promise<ProviderCredential> {
    assertSafeProviderId(credential.providerId);
    return this.withWriteLock(async () => {
      const { data } = await this.readUnlockedData();
      const record: ProviderCredential = {
        providerId: credential.providerId,
        apiKey: credential.apiKey,
        ...(credential.baseUrl !== undefined
          ? { baseUrl: credential.baseUrl }
          : {}),
        ...(credential.organizationId !== undefined
          ? { organizationId: credential.organizationId }
          : {}),
        ...(credential.headers !== undefined
          ? { headers: { ...credential.headers } }
          : {}),
        updatedAt: credential.updatedAt ?? Date.now(),
      };

      data.credentials[record.providerId] = record;
      await this.persistVaultData(data, options.passphrase);
      return cloneCredential(record);
    });
  }

  async removeCredential(
    providerId: string,
    options: { passphrase?: string } = {},
  ): Promise<boolean> {
    assertSafeProviderId(providerId);
    return this.withWriteLock(async () => {
      const { data } = await this.readUnlockedData();
      if (!Object.hasOwn(data.credentials, providerId)) {
        return false;
      }
      delete data.credentials[providerId];
      await this.persistVaultData(data, options.passphrase);
      return true;
    });
  }

  async clearAll(): Promise<void> {
    return this.withWriteLock(async () => {
      this.activeKeyContext = null;
      await this.clearSessionData();
      await this.local.remove([
        VAULT_META_KEY,
        VAULT_CIPHERTEXT_KEY,
        VAULT_CONVENIENCE_KEY,
      ]);
      await this.alarms.clear(VAULT_AUTOLOCK_ALARM);
    });
  }
}

export async function exportEncryptedBackup(
  data: VaultData,
  passphrase: string,
): Promise<EncryptedVaultEnvelope> {
  return encryptVaultJson(cloneVaultData(data), passphrase);
}
