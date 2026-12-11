import { browser } from 'wxt/browser';
import { safeListen } from '../shared/browser-events';
import {
  createEncryptedVault,
  type EncryptedVaultEnvelope,
  openEncryptedVault,
  sealEncryptedVault,
  type VaultKeyContext,
} from './crypto';
import {
  VaultLockedError,
  VaultOptInRequiredError,
  VaultReauthRequiredError,
  VaultUninitializedError,
} from './errors';
import * as SA from './storage-access';

export * from './errors';
export * from './storage-access';

export class VaultStore {
  private readonly local: SA.StorageAreaLike;
  private readonly session: SA.StorageAreaLike;
  private readonly usesDefaultBrowserStorage: boolean;
  private readonly statusListeners = new Set<() => void>();
  private activeKeyContext: VaultKeyContext | null = null;
  private disposeAlarmListener: (() => void) | null = null;
  private disposeStorageListener: (() => void) | null = null;
  private storageChangeSubscribed = false;

  constructor(deps: SA.VaultStoreDependencies = {}) {
    this.usesDefaultBrowserStorage =
      deps.localStorage === undefined && deps.sessionStorage === undefined;
    this.local = deps.localStorage ?? browser.storage.local;
    this.session = deps.sessionStorage ?? browser.storage.session;
  }

  private runLocked<T>(fn: () => Promise<T>): Promise<T> {
    return SA.withVaultWriteLock(
      this.local,
      this.usesDefaultBrowserStorage,
      fn,
    );
  }

  private readLocalState(): Promise<SA.LocalVaultState> {
    return SA.readLocalVaultState(this.local);
  }

  private readSession(): Promise<SA.VaultData | null> {
    return SA.readVaultData(this.session, SA.VAULT_SESSION_KEY);
  }

  private openCiphertext(ciphertext: unknown, passphrase: string) {
    return openEncryptedVault<SA.VaultData>(ciphertext, passphrase);
  }

  private emitStatusChanged(): void {
    for (const listener of this.statusListeners) {
      try {
        listener();
      } catch {
        // Isolate subscriber failures from vault operations.
      }
    }
  }

  private notifyLocalMutation(): void {
    if (!this.usesDefaultBrowserStorage || !this.storageChangeSubscribed) {
      this.emitStatusChanged();
    }
  }

  private async commitModeTransition(
    mode: SA.VaultMode,
    data: SA.VaultData,
    autoLockMinutes: number,
    options: SA.SetModeOptions = {},
  ): Promise<void> {
    let nextKeyContext: VaultKeyContext | null = null;
    let ciphertext: EncryptedVaultEnvelope | null = null;
    if (mode === 'vault') {
      if (!options.passphrase) {
        throw new Error(
          'Switching to passphrase-locked vault mode requires a passphrase.',
        );
      }
      const created = await createEncryptedVault(
        SA.cloneVaultData(data),
        options.passphrase,
      );
      ciphertext = created.envelope;
      nextKeyContext = created.keyContext;
    }

    await SA.commitModeStorage(this.local, this.session, {
      mode,
      data,
      autoLockMinutes,
      ciphertext,
      allowUnrestrictedLocalStorage: options.allowUnrestrictedLocalStorage,
    });
    this.activeKeyContext = nextKeyContext;
    this.notifyLocalMutation();
  }

  private async resolvePreservedData(
    state: SA.LocalVaultState,
    passphrase?: string,
  ): Promise<SA.VaultData> {
    if (state.meta.mode === 'convenience') {
      return state.convenienceData ?? SA.createEmptyVaultData();
    }
    const sessionData = await this.readSession();
    if (sessionData) return sessionData;
    if (state.meta.mode !== 'vault' || !state.ciphertext) {
      return SA.createEmptyVaultData();
    }
    if (!passphrase) throw new VaultLockedError();
    // Side-effect-free decrypt before preflight so failed switches never leak plaintext into session RAM.
    const opened = await this.openCiphertext(state.ciphertext, passphrase);
    return SA.normalizeVaultData(opened.data);
  }

  registerAutoLockListener(): () => void {
    if (!this.disposeAlarmListener) {
      this.disposeAlarmListener = safeListen(browser.alarms?.onAlarm, (a) => {
        if (a.name === SA.VAULT_AUTOLOCK_ALARM) void this.lock();
      });
    }
    return () => {
      this.disposeAlarmListener?.();
      this.disposeAlarmListener = null;
    };
  }

  onStatusChanged(listener: () => void): () => void {
    this.statusListeners.add(listener);
    if (
      this.statusListeners.size === 1 &&
      typeof browser.storage?.onChanged?.addListener === 'function'
    ) {
      this.storageChangeSubscribed = true;
      this.disposeStorageListener = safeListen(
        browser.storage.onChanged,
        (changes) => {
          if (Object.keys(changes).some((k) => SA.VAULT_STORAGE_KEYS.has(k))) {
            this.emitStatusChanged();
          }
        },
      );
    }
    return () => {
      this.statusListeners.delete(listener);
      if (this.statusListeners.size === 0) {
        this.disposeStorageListener?.();
        this.disposeStorageListener = null;
        this.storageChangeSubscribed = false;
      }
    };
  }

  async getStatus(): Promise<SA.VaultStatus> {
    const { meta, ciphertext, convenienceData } = await this.readLocalState();
    const activeData =
      meta.mode === 'convenience' ? convenienceData : await this.readSession();
    return {
      mode: meta.mode,
      initialized: meta.mode === 'vault' ? ciphertext !== null : true,
      locked: meta.mode === 'convenience' ? false : activeData === null,
      autoLockMinutes: meta.autoLockMinutes,
      providerIds: activeData ? Object.keys(activeData.credentials) : [],
    };
  }

  async initializeVault(
    passphrase: string,
    initialData: SA.VaultData = SA.createEmptyVaultData(),
  ): Promise<void> {
    return this.runLocked(async () => {
      const { meta } = await this.readLocalState();
      await this.commitModeTransition(
        'vault',
        initialData,
        meta.autoLockMinutes,
        { passphrase },
      );
    });
  }

  async unlock(passphrase: string): Promise<SA.VaultData> {
    return this.runLocked(async () => {
      const { meta, ciphertext, convenienceData } = await this.readLocalState();
      if (meta.mode === 'convenience') {
        return convenienceData ?? SA.createEmptyVaultData();
      }
      let data: SA.VaultData;
      if (meta.mode === 'session') {
        const existing = await this.readSession();
        data = existing ?? SA.createEmptyVaultData();
        if (!existing) await SA.writeSessionVaultData(this.session, data);
      } else {
        if (!ciphertext) throw new VaultUninitializedError();
        const opened = await this.openCiphertext(ciphertext, passphrase);
        data = SA.normalizeVaultData(opened.data);
        this.activeKeyContext = opened.keyContext;
        await SA.writeSessionVaultData(this.session, data);
      }
      await SA.scheduleVaultAutoLock(meta.autoLockMinutes);
      this.notifyLocalMutation();
      return data;
    });
  }

  async lock(): Promise<void> {
    return this.runLocked(async () => {
      this.activeKeyContext = null;
      await this.session.remove(SA.VAULT_SESSION_KEY);
      await browser.alarms.clear(SA.VAULT_AUTOLOCK_ALARM);
      this.notifyLocalMutation();
    });
  }

  async touchAutoLock(): Promise<void> {
    return this.runLocked(async () => {
      const { meta } = await this.readLocalState();
      await SA.refreshVaultAutoLockIfActive(
        this.session,
        meta.mode,
        meta.autoLockMinutes,
      );
    });
  }

  async setAutoLockMinutes(minutes: number): Promise<void> {
    if (!Number.isFinite(minutes) || minutes < 0) {
      throw new Error(
        'Auto-lock minutes must be a non-negative finite number.',
      );
    }
    return this.runLocked(async () => {
      const { meta } = await this.readLocalState();
      await this.local.set({
        [SA.VAULT_META_KEY]: {
          ...meta,
          autoLockMinutes: minutes,
          updatedAt: Date.now(),
        },
      });
      await SA.refreshVaultAutoLockIfActive(this.session, meta.mode, minutes);
      this.notifyLocalMutation();
    });
  }

  async setMode(
    mode: SA.VaultMode,
    options: SA.SetModeOptions = {},
  ): Promise<void> {
    if (mode === 'convenience' && options.explicitOptIn !== true) {
      throw new VaultOptInRequiredError();
    }
    if (mode === 'vault' && !options.passphrase) {
      throw new Error(
        'Switching to passphrase-locked vault mode requires a passphrase.',
      );
    }
    return this.runLocked(async () => {
      const state = await this.readLocalState();
      const currentData = options.preserveCredentials
        ? await this.resolvePreservedData(state, options.passphrase)
        : SA.createEmptyVaultData();
      await this.commitModeTransition(
        mode,
        currentData,
        state.meta.autoLockMinutes,
        options,
      );
    });
  }

  async changePassphrase(
    currentPassphrase: string,
    newPassphrase: string,
  ): Promise<void> {
    if (typeof newPassphrase !== 'string' || newPassphrase.length === 0) {
      throw new Error('New passphrase must not be empty.');
    }
    return this.runLocked(async () => {
      const { meta, ciphertext } = await this.readLocalState();
      if (meta.mode !== 'vault') {
        throw new Error('Passphrase changes are only supported in vault mode.');
      }
      if (!ciphertext) throw new VaultUninitializedError();
      const opened = await this.openCiphertext(ciphertext, currentPassphrase);
      await this.commitModeTransition(
        'vault',
        SA.normalizeVaultData(opened.data),
        meta.autoLockMinutes,
        { passphrase: newPassphrase },
      );
    });
  }

  private async persistVaultData(
    data: SA.VaultData,
    state: SA.LocalVaultState,
    passphrase?: string,
  ): Promise<void> {
    const { meta, ciphertext } = state;
    if (meta.mode === 'convenience') {
      await SA.ensureLocalConvenienceAccessLevel(
        this.local,
        meta.allowUnrestrictedLocalStorage,
      );
      await this.local.set({
        [SA.VAULT_CONVENIENCE_KEY]: SA.cloneVaultData(data),
      });
      this.notifyLocalMutation();
      return;
    }
    if (meta.mode === 'vault') {
      let keyContext = this.activeKeyContext;
      if (passphrase) {
        if (!ciphertext) throw new VaultUninitializedError();
        // Verify supplied passphrase matches the existing vault before overwriting it.
        keyContext = (await this.openCiphertext(ciphertext, passphrase))
          .keyContext;
        this.activeKeyContext = keyContext;
      } else if (!keyContext) {
        throw new VaultReauthRequiredError();
      }
      const envelope = await sealEncryptedVault(data, keyContext);
      await this.local.set({ [SA.VAULT_CIPHERTEXT_KEY]: envelope });
    }
    await SA.writeSessionVaultData(this.session, data);
    await SA.scheduleVaultAutoLock(meta.autoLockMinutes);
    this.notifyLocalMutation();
  }

  private async mutateCredential<T>(
    providerId: string,
    passphrase: string | undefined,
    mutator: (data: SA.VaultData) => { changed: boolean; result: T },
  ): Promise<T> {
    SA.assertSafeProviderId(providerId);
    return this.runLocked(async () => {
      const state = await this.readLocalState();
      const { data } = await SA.readUnlockedVaultData(
        this.local,
        this.session,
        state,
      );
      const { changed, result } = mutator(data);
      if (changed) await this.persistVaultData(data, state, passphrase);
      return result;
    });
  }

  async getCredential(id: string): Promise<SA.ProviderCredential | null> {
    SA.assertSafeProviderId(id);
    const { mode, data } = await SA.readUnlockedVaultData(
      this.local,
      this.session,
    );
    if (mode !== 'convenience') await this.touchAutoLock();
    return Object.hasOwn(data.credentials, id)
      ? (data.credentials[id] ?? null)
      : null;
  }

  async setCredential(
    cred: Omit<SA.ProviderCredential, 'updatedAt'> & { updatedAt?: number },
    options: { passphrase?: string } = {},
  ): Promise<SA.ProviderCredential> {
    return this.mutateCredential(cred.providerId, options.passphrase, (d) => {
      const rec = SA.cloneCredential({
        ...cred,
        updatedAt: cred.updatedAt ?? Date.now(),
      });
      d.credentials[rec.providerId] = rec;
      return { changed: true, result: SA.cloneCredential(rec) };
    });
  }

  async removeCredential(
    providerId: string,
    options: { passphrase?: string } = {},
  ): Promise<boolean> {
    return this.mutateCredential(providerId, options.passphrase, (d) => {
      if (!Object.hasOwn(d.credentials, providerId)) {
        return { changed: false, result: false };
      }
      delete d.credentials[providerId];
      return { changed: true, result: true };
    });
  }
}
