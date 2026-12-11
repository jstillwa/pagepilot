import { browser } from 'wxt/browser';
import { getErrorMessage } from '../shared/errors';
import { isFiniteNumber, isPlainObject } from '../shared/guards';
import type { EncryptedVaultEnvelope } from './crypto';
import {
  VaultLocalAccessLevelError,
  VaultLockedError,
  VaultUninitializedError,
} from './errors';

export type VaultMode = 'vault' | 'session' | 'convenience';

export const DEFAULT_AUTOLOCK_MINUTES = 30;
export const VAULT_AUTOLOCK_ALARM = 'byok-vault-autolock';
const VAULT_WRITE_LOCK_NAME = 'byok_vault_write_lock';

export const VAULT_META_KEY = 'byok_vault_meta';
export const VAULT_CIPHERTEXT_KEY = 'byok_vault_ciphertext';
export const VAULT_CONVENIENCE_KEY = 'byok_vault_convenience_data';
export const VAULT_SESSION_KEY = 'byok_vault_session_data';

export const VAULT_STORAGE_KEYS = new Set([
  VAULT_META_KEY,
  VAULT_CIPHERTEXT_KEY,
  VAULT_CONVENIENCE_KEY,
  VAULT_SESSION_KEY,
]);

const storageWriteTails = new WeakMap<object, Promise<void>>();

export interface ProviderCredential {
  providerId: string;
  apiKey: string;
  baseUrl?: string;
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

export interface SetModeOptions {
  explicitOptIn?: boolean;
  allowUnrestrictedLocalStorage?: boolean;
  passphrase?: string;
  preserveCredentials?: boolean;
}

export interface VaultStoreDependencies {
  localStorage?: StorageAreaLike;
  sessionStorage?: StorageAreaLike;
}

export interface LocalVaultState {
  meta: VaultMetadata;
  ciphertext: EncryptedVaultEnvelope | null;
  convenienceData: VaultData | null;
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

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const createEmptyVaultData = (): VaultData => ({ credentials: {} });

export function isVaultData(value: unknown): value is VaultData {
  return isPlainObject(value) && isPlainObject(value.credentials);
}

export function parseVaultMetadata(raw: unknown): VaultMetadata {
  if (!isPlainObject(raw)) {
    return {
      mode: 'vault',
      autoLockMinutes: DEFAULT_AUTOLOCK_MINUTES,
      updatedAt: 0,
    };
  }
  const mode: VaultMode =
    raw.mode === 'vault' || raw.mode === 'session' || raw.mode === 'convenience'
      ? raw.mode
      : 'vault';
  const autoLockMinutes =
    isFiniteNumber(raw.autoLockMinutes) && raw.autoLockMinutes >= 0
      ? raw.autoLockMinutes
      : DEFAULT_AUTOLOCK_MINUTES;
  const updatedAt = isFiniteNumber(raw.updatedAt) ? raw.updatedAt : 0;
  return {
    mode,
    autoLockMinutes,
    updatedAt,
    ...(raw.allowUnrestrictedLocalStorage === true
      ? { allowUnrestrictedLocalStorage: true }
      : {}),
  };
}

export function assertSafeProviderId(providerId: string): void {
  if (
    typeof providerId !== 'string' ||
    !providerId ||
    FORBIDDEN_KEYS.has(providerId)
  ) {
    throw new Error('Invalid providerId.');
  }
}

export function cloneCredential(cred: ProviderCredential): ProviderCredential {
  return {
    providerId: cred.providerId,
    apiKey: cred.apiKey,
    ...(cred.baseUrl !== undefined ? { baseUrl: cred.baseUrl } : {}),
    ...(cred.headers !== undefined ? { headers: { ...cred.headers } } : {}),
    updatedAt: cred.updatedAt,
  };
}

export function cloneVaultData(data: VaultData): VaultData {
  const credentials: Record<string, ProviderCredential> = {};
  for (const [id, cred] of Object.entries(data.credentials)) {
    if (!FORBIDDEN_KEYS.has(id) && isPlainObject(cred)) {
      credentials[id] = cloneCredential(cred as unknown as ProviderCredential);
    }
  }
  return { credentials };
}

export function normalizeVaultData(value: unknown): VaultData {
  return isVaultData(value) ? cloneVaultData(value) : createEmptyVaultData();
}

export async function readVaultData(
  area: StorageAreaLike,
  key: string,
): Promise<VaultData | null> {
  const result = await area.get(key);
  return isVaultData(result[key]) ? cloneVaultData(result[key]) : null;
}

export async function readLocalVaultState(
  local: StorageAreaLike,
): Promise<LocalVaultState> {
  const result = await local.get([
    VAULT_META_KEY,
    VAULT_CIPHERTEXT_KEY,
    VAULT_CONVENIENCE_KEY,
  ]);
  const rawConv = result[VAULT_CONVENIENCE_KEY];
  return {
    meta: parseVaultMetadata(result[VAULT_META_KEY]),
    ciphertext:
      (result[VAULT_CIPHERTEXT_KEY] as EncryptedVaultEnvelope | undefined) ??
      null,
    convenienceData: isVaultData(rawConv) ? cloneVaultData(rawConv) : null,
  };
}

export async function readUnlockedVaultData(
  local: StorageAreaLike,
  session: StorageAreaLike,
  localState?: LocalVaultState,
): Promise<{ mode: VaultMode; data: VaultData }> {
  const state = localState ?? (await readLocalVaultState(local));
  if (state.meta.mode === 'convenience') {
    return {
      mode: 'convenience',
      data: state.convenienceData ?? createEmptyVaultData(),
    };
  }
  const sessionData = await readVaultData(session, VAULT_SESSION_KEY);
  if (state.meta.mode === 'session') {
    return { mode: 'session', data: sessionData ?? createEmptyVaultData() };
  }
  if (!state.ciphertext) throw new VaultUninitializedError();
  if (!sessionData) throw new VaultLockedError();
  return { mode: 'vault', data: sessionData };
}

export async function applyTrustedContextsAccessLevel(
  area: Pick<StorageAreaLike, 'setAccessLevel'> | undefined,
): Promise<boolean> {
  if (!area || typeof area.setAccessLevel !== 'function') return false;
  try {
    await area.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    return true;
  } catch {
    return false;
  }
}

export async function writeSessionVaultData(
  session: StorageAreaLike,
  data: VaultData,
): Promise<void> {
  await applyTrustedContextsAccessLevel(session);
  await session.set({ [VAULT_SESSION_KEY]: cloneVaultData(data) });
}

export async function scheduleVaultAutoLock(
  autoLockMinutes: number,
): Promise<void> {
  await browser.alarms.clear(VAULT_AUTOLOCK_ALARM);
  if (autoLockMinutes > 0) {
    await browser.alarms.create(VAULT_AUTOLOCK_ALARM, {
      delayInMinutes: autoLockMinutes,
    });
  }
}

export async function refreshVaultAutoLockIfActive(
  session: StorageAreaLike,
  mode: VaultMode,
  minutes: number,
): Promise<void> {
  if (
    mode !== 'convenience' &&
    (await readVaultData(session, VAULT_SESSION_KEY)) !== null
  ) {
    await scheduleVaultAutoLock(minutes);
  }
}

export async function ensureLocalConvenienceAccessLevel(
  area: Pick<StorageAreaLike, 'setAccessLevel'>,
  allowUnrestrictedLocalStorage?: boolean,
): Promise<void> {
  if (typeof area.setAccessLevel === 'function') {
    if (await applyTrustedContextsAccessLevel(area)) return;
    throw new VaultLocalAccessLevelError(
      'Failed to restrict storage.local to TRUSTED_CONTEXTS; refusing unencrypted convenience mode.',
    );
  }
  if (allowUnrestrictedLocalStorage !== true) {
    throw new VaultLocalAccessLevelError(
      'storage.local.setAccessLevel is unavailable in this browser; explicit allowUnrestrictedLocalStorage consent is required because storage.local is readable by content scripts.',
    );
  }
}

export async function atomicSetAndBestEffortRemove(
  area: Pick<StorageAreaLike, 'set' | 'remove'>,
  items: Record<string, unknown>,
  removeKeys: string | string[],
): Promise<void> {
  await area.set(items);
  try {
    await area.remove(removeKeys);
  } catch {
    // Retired keys were already overwritten to null atomically in area.set above.
  }
}

async function rollbackSessionAfterLocalError(
  session: StorageAreaLike,
  priorSessionData: VaultData | null,
  localErr: unknown,
): Promise<never> {
  try {
    if (priorSessionData) {
      await writeSessionVaultData(session, priorSessionData);
    } else {
      try {
        await session.remove(VAULT_SESSION_KEY);
      } catch {
        await session.set({ [VAULT_SESSION_KEY]: null });
      }
    }
  } catch (rollbackErr) {
    const localMsg = getErrorMessage(localErr, 200, 'local write failed');
    const rbMsg = getErrorMessage(rollbackErr, 200, 'session rollback failed');
    throw new Error(
      `Vault mode transition failed (${localMsg}) and session rollback failed (${rbMsg}).`,
    );
  }
  throw localErr;
}

export async function commitModeStorage(
  local: StorageAreaLike,
  session: StorageAreaLike,
  params: {
    mode: VaultMode;
    data: VaultData;
    autoLockMinutes: number;
    ciphertext?: EncryptedVaultEnvelope | null;
    allowUnrestrictedLocalStorage?: boolean;
  },
): Promise<void> {
  const {
    mode,
    data,
    autoLockMinutes,
    ciphertext,
    allowUnrestrictedLocalStorage,
  } = params;
  const normalized = cloneVaultData(data);
  const meta: VaultMetadata = {
    mode,
    autoLockMinutes,
    updatedAt: Date.now(),
    ...(mode === 'convenience' && allowUnrestrictedLocalStorage === true
      ? { allowUnrestrictedLocalStorage: true }
      : {}),
  };

  if (mode === 'convenience') {
    await ensureLocalConvenienceAccessLevel(
      local,
      allowUnrestrictedLocalStorage,
    );
    const items = {
      [VAULT_CONVENIENCE_KEY]: normalized,
      [VAULT_CIPHERTEXT_KEY]: null,
      [VAULT_META_KEY]: meta,
    };
    await atomicSetAndBestEffortRemove(local, items, VAULT_CIPHERTEXT_KEY);
    await session.remove(VAULT_SESSION_KEY);
    await browser.alarms.clear(VAULT_AUTOLOCK_ALARM);
    return;
  }

  if (mode === 'vault') {
    const items = {
      [VAULT_CIPHERTEXT_KEY]: ciphertext ?? null,
      [VAULT_CONVENIENCE_KEY]: null,
      [VAULT_META_KEY]: meta,
    };
    await atomicSetAndBestEffortRemove(local, items, VAULT_CONVENIENCE_KEY);
    await writeSessionVaultData(session, normalized);
    await scheduleVaultAutoLock(autoLockMinutes);
    return;
  }

  const priorSessionData = await readVaultData(session, VAULT_SESSION_KEY);
  await writeSessionVaultData(session, normalized);
  try {
    const items = {
      [VAULT_CIPHERTEXT_KEY]: null,
      [VAULT_CONVENIENCE_KEY]: null,
      [VAULT_META_KEY]: meta,
    };
    await atomicSetAndBestEffortRemove(local, items, [
      VAULT_CIPHERTEXT_KEY,
      VAULT_CONVENIENCE_KEY,
    ]);
  } catch (err) {
    await rollbackSessionAfterLocalError(session, priorSessionData, err);
  }
  await scheduleVaultAutoLock(autoLockMinutes);
}

export async function withVaultWriteLock<T>(
  local: object,
  useNavigatorLock: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = storageWriteTails.get(local) ?? Promise.resolve();
  let releaseTail!: () => void;
  const currentTail = new Promise<void>((resolve) => {
    releaseTail = resolve;
  });
  storageWriteTails.set(local, currentTail);

  await previous;
  try {
    const lockManager = useNavigatorLock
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
