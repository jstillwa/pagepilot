import type { RefObject } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { getErrorMessage } from '../../../../src/shared/errors';
import {
  VaultLocalAccessLevelError,
  type VaultMode,
  type VaultStatus,
  type VaultStore,
} from '../../../../src/vault/vault-store';

export interface VaultSectionProps {
  vaultHeadingRef: RefObject<HTMLHeadingElement | null>;
  vaultStore: VaultStore;
  vaultStatus: VaultStatus | null;
  onRefreshVaultStatus: () => Promise<void>;
  onFeedback: (kind: 'ok' | 'err', text: string) => void;
}

function getVaultStatusBadge(vaultStatus: VaultStatus | null): {
  cls: string;
  label: string;
} {
  if (!vaultStatus) return { cls: 'badge-neutral', label: 'Checking...' };
  if (vaultStatus.mode === 'convenience')
    return { cls: 'badge-warn', label: 'Unencrypted' };
  if (vaultStatus.mode === 'vault' && !vaultStatus.initialized) {
    return { cls: 'badge-warn', label: 'Uninitialized' };
  }
  return vaultStatus.locked
    ? { cls: 'badge-warn', label: 'Locked' }
    : { cls: 'badge-ok', label: 'Unlocked' };
}

function isVaultMode(value: string): value is VaultMode {
  return value === 'vault' || value === 'session' || value === 'convenience';
}

function SecretField({
  label,
  value,
  onInput,
  testId,
}: {
  label: string;
  value: string;
  onInput: (val: string) => void;
  testId: string;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      <input
        type="password"
        className="input"
        value={value}
        onInput={(e) => onInput(e.currentTarget.value)}
        data-testid={testId}
      />
    </label>
  );
}

export function VaultSection({
  vaultHeadingRef,
  vaultStore,
  vaultStatus,
  onRefreshVaultStatus,
  onFeedback,
}: VaultSectionProps) {
  const [passphraseInput, setPassphraseInput] = useState('');
  const [confirmPassphraseInput, setConfirmPassphraseInput] = useState('');
  const [modePassphraseInput, setModePassphraseInput] = useState('');
  const [modeConfirmPassphraseInput, setModeConfirmPassphraseInput] =
    useState('');
  const [selectedVaultMode, setSelectedVaultMode] = useState<VaultMode>(
    vaultStatus?.mode ?? 'vault',
  );
  const [convenienceOptIn, setConvenienceOptIn] = useState(false);
  const [allowUnrestrictedLocal, setAllowUnrestrictedLocal] = useState(false);
  const [needsUnrestrictedConsent, setNeedsUnrestrictedConsent] =
    useState(false);

  useEffect(() => {
    if (vaultStatus) setSelectedVaultMode(vaultStatus.mode);
  }, [vaultStatus?.mode]);

  const clearInputs = () => {
    setPassphraseInput('');
    setConfirmPassphraseInput('');
    setModePassphraseInput('');
    setModeConfirmPassphraseInput('');
  };

  const runVaultAction = async (
    fn: () => Promise<void>,
    okText: string,
    fallback: string,
  ) => {
    try {
      await fn();
      clearInputs();
      await onRefreshVaultStatus();
      onFeedback('ok', okText);
    } catch (err) {
      if (err instanceof VaultLocalAccessLevelError)
        setNeedsUnrestrictedConsent(true);
      onFeedback('err', getErrorMessage(err, 240, fallback));
    }
  };

  const handleInitializeVault = () => {
    if (!passphraseInput) return onFeedback('err', 'Enter a vault passphrase.');
    if (passphraseInput !== confirmPassphraseInput)
      return onFeedback('err', 'Passphrases do not match.');
    return runVaultAction(
      () => vaultStore.initializeVault(passphraseInput),
      'Encrypted vault initialized and unlocked.',
      'Vault init failed.',
    );
  };

  const handleApplyVaultMode = () => {
    if (vaultStatus && selectedVaultMode === vaultStatus.mode) {
      onFeedback('ok', `Vault storage mode is already "${selectedVaultMode}".`);
      return;
    }
    if (selectedVaultMode === 'convenience' && !convenienceOptIn) {
      onFeedback(
        'err',
        'Check the explicit warning checkbox before enabling unencrypted convenience mode.',
      );
      return;
    }
    if (selectedVaultMode === 'vault') {
      if (!modePassphraseInput) {
        onFeedback('err', 'Enter a passphrase to enable encrypted vault mode.');
        return;
      }
      if (modePassphraseInput !== modeConfirmPassphraseInput) {
        onFeedback('err', 'Passphrases do not match.');
        return;
      }
    }
    return runVaultAction(
      async () => {
        if (selectedVaultMode === 'convenience') {
          await vaultStore.setMode('convenience', {
            explicitOptIn: true,
            preserveCredentials: true,
            allowUnrestrictedLocalStorage: allowUnrestrictedLocal,
            ...(passphraseInput ? { passphrase: passphraseInput } : {}),
          });
        } else if (selectedVaultMode === 'session') {
          await vaultStore.setMode('session', {
            preserveCredentials: true,
            ...(passphraseInput ? { passphrase: passphraseInput } : {}),
          });
        } else {
          await vaultStore.setMode('vault', {
            passphrase: modePassphraseInput,
            preserveCredentials: true,
          });
        }
        setConvenienceOptIn(false);
        setAllowUnrestrictedLocal(false);
        setNeedsUnrestrictedConsent(false);
      },
      `Vault storage mode set to "${selectedVaultMode}".`,
      'Failed to change mode.',
    );
  };

  const statusBadge = getVaultStatusBadge(vaultStatus);
  const showReturnToVaultInputs =
    selectedVaultMode === 'vault' &&
    vaultStatus !== null &&
    vaultStatus.mode !== 'vault';

  return (
    <section className="drawer-card">
      <h3 ref={vaultHeadingRef} tabIndex={-1}>
        API Key Vault
      </h3>
      <div className="vault-status-row" data-testid="vault-status-summary">
        <span className="badge badge-neutral">
          Mode: {vaultStatus?.mode ?? 'vault'}
        </span>
        <span
          className={`badge ${statusBadge.cls}`}
          data-testid="vault-status-badge"
        >
          {statusBadge.label}
        </span>
        <span className="badge badge-neutral">
          Keys: {vaultStatus?.providerIds.length ?? 0}
        </span>
      </div>

      {vaultStatus?.mode === 'vault' && !vaultStatus.initialized ? (
        <form
          className="vault-box"
          onSubmit={(e) => {
            e.preventDefault();
            void handleInitializeVault();
          }}
          data-testid="vault-init-form"
        >
          <SecretField
            label="Create Vault Passphrase"
            value={passphraseInput}
            onInput={setPassphraseInput}
            testId="vault-passphrase-input"
          />
          <SecretField
            label="Confirm Passphrase"
            value={confirmPassphraseInput}
            onInput={setConfirmPassphraseInput}
            testId="vault-passphrase-confirm"
          />
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            data-testid="vault-init-btn"
          >
            Initialize Encrypted Vault
          </button>
        </form>
      ) : null}

      {vaultStatus?.mode === 'vault' && vaultStatus.initialized ? (
        <div className="vault-box">
          {vaultStatus.locked ? (
            <form
              className="vault-form-stack"
              onSubmit={(e) => {
                e.preventDefault();
                void runVaultAction(
                  async () => {
                    await vaultStore.unlock(passphraseInput);
                  },
                  'Vault unlocked in session RAM.',
                  'Vault unlock failed.',
                );
              }}
              data-testid="vault-unlock-form"
            >
              <SecretField
                label="Unlock Passphrase"
                value={passphraseInput}
                onInput={setPassphraseInput}
                testId="vault-unlock-input"
              />
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                data-testid="vault-unlock-btn"
              >
                Unlock Vault
              </button>
            </form>
          ) : (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() =>
                void runVaultAction(
                  () => vaultStore.lock(),
                  'Vault locked; session keys cleared.',
                  'Vault lock failed.',
                )
              }
              data-testid="vault-lock-btn"
            >
              Lock Vault Now
            </button>
          )}
        </div>
      ) : null}

      <label className="field">
        <span>Storage Mode</span>
        <select
          className="input"
          value={selectedVaultMode}
          onChange={(e) => {
            const val = e.currentTarget.value;
            if (!isVaultMode(val)) return;
            setSelectedVaultMode(val);
            setConvenienceOptIn(false);
            setAllowUnrestrictedLocal(false);
            setNeedsUnrestrictedConsent(false);
            setModePassphraseInput('');
            setModeConfirmPassphraseInput('');
          }}
          data-testid="vault-mode-select"
        >
          <option value="vault">
            Passphrase-Locked AES-256-GCM Vault (Recommended)
          </option>
          <option value="session">
            Session-Only RAM (Clears on Browser Exit)
          </option>
          <option value="convenience">
            Unencrypted Convenience Mode (Not Recommended)
          </option>
        </select>
      </label>

      {showReturnToVaultInputs ? (
        <div className="vault-box" data-testid="vault-return-box">
          <SecretField
            label="New Encrypted Vault Passphrase"
            value={modePassphraseInput}
            onInput={setModePassphraseInput}
            testId="vault-mode-passphrase-input"
          />
          <SecretField
            label="Confirm New Vault Passphrase"
            value={modeConfirmPassphraseInput}
            onInput={setModeConfirmPassphraseInput}
            testId="vault-mode-passphrase-confirm"
          />
        </div>
      ) : null}

      {selectedVaultMode === 'convenience' ? (
        <div className="warning-box">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={convenienceOptIn}
              onChange={(e) => setConvenienceOptIn(e.currentTarget.checked)}
              data-testid="vault-convenience-optin"
            />
            <span>
              I understand API keys will be stored unencrypted in extension
              local storage.
            </span>
          </label>
          {needsUnrestrictedConsent ? (
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={allowUnrestrictedLocal}
                onChange={(e) =>
                  setAllowUnrestrictedLocal(e.currentTarget.checked)
                }
                data-testid="vault-unrestricted-optin"
              />
              <span>
                Browser lacks TRUSTED_CONTEXTS isolation on local storage;
                proceed anyway.
              </span>
            </label>
          ) : null}
        </div>
      ) : null}

      <div className="btn-row">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void handleApplyVaultMode()}
          data-testid="vault-apply-mode-btn"
        >
          Apply Storage Mode
        </button>
        <label className="inline-field">
          <span>Auto-lock (min)</span>
          <select
            className="input input-compact"
            value={String(vaultStatus?.autoLockMinutes ?? 30)}
            onChange={(e) => {
              const mins = Number.parseInt(e.currentTarget.value, 10);
              void runVaultAction(
                () => vaultStore.setAutoLockMinutes(mins),
                'Auto-lock updated.',
                'Failed to update auto-lock.',
              );
            }}
          >
            {['5', '15', '30', '60'].map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
            <option value="0">Never</option>
          </select>
        </label>
      </div>
    </section>
  );
}
