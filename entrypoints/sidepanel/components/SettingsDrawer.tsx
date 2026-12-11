import { useEffect, useState } from 'preact/hooks';
import type { MockScript } from '../../../src/llm/types';
import {
  getOllamaOriginsHint,
  type HostPermissionManager,
} from '../../../src/permissions/host-permissions';
import {
  getProviderProfile,
  listProviderProfiles,
  type ProviderId,
} from '../../../src/providers/registry';
import {
  VaultLocalAccessLevelError,
  type VaultMode,
  type VaultStatus,
  type VaultStore,
} from '../../../src/vault/vault-store';
import {
  formatDomainListText,
  isValidMockScript,
  parseDomainListText,
  type SidePanelUiSettings,
} from '../storage';

export interface SettingsDrawerProps {
  open: boolean;
  onClose: () => void;
  settings: SidePanelUiSettings;
  onUpdateSettings: (next: SidePanelUiSettings) => Promise<void>;
  vaultStore: VaultStore;
  vaultStatus: VaultStatus | null;
  onRefreshVaultStatus: () => Promise<void>;
  hostPermissions: HostPermissionManager;
  hasAllUrls: boolean;
  onRefreshPermissions: () => Promise<void>;
  mockScriptText: string;
  onSaveMockScript: (
    script: MockScript | null,
    rawText: string,
  ) => Promise<void>;
}

export function SettingsDrawer({
  open,
  onClose,
  settings,
  onUpdateSettings,
  vaultStore,
  vaultStatus,
  onRefreshVaultStatus,
  hostPermissions,
  hasAllUrls,
  onRefreshPermissions,
  mockScriptText,
  onSaveMockScript,
}: SettingsDrawerProps) {
  const profiles = listProviderProfiles();
  const activeProfile = getProviderProfile(settings.providerId);

  const [modelInput, setModelInput] = useState(settings.model);
  const [baseUrlInput, setBaseUrlInput] = useState(settings.customBaseUrl);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [hasStoredKey, setHasStoredKey] = useState(false);
  const [hasProviderPerm, setHasProviderPerm] = useState(false);

  const [passphraseInput, setPassphraseInput] = useState('');
  const [confirmPassphraseInput, setConfirmPassphraseInput] = useState('');
  const [selectedVaultMode, setSelectedVaultMode] = useState<VaultMode>(
    vaultStatus?.mode ?? 'vault',
  );
  const [convenienceOptIn, setConvenienceOptIn] = useState(false);
  const [allowUnrestrictedLocal, setAllowUnrestrictedLocal] = useState(false);
  const [needsUnrestrictedConsent, setNeedsUnrestrictedConsent] =
    useState(false);

  const [allowlistText, setAllowlistText] = useState(
    formatDomainListText(settings.domainPolicy.allowlist),
  );
  const [blocklistText, setBlocklistText] = useState(
    formatDomainListText(settings.domainPolicy.blocklist),
  );
  const [guardlistOverridesText, setGuardlistOverridesText] = useState(
    formatDomainListText(settings.domainPolicy.guardlistOverrides),
  );
  const [includeGuardlist, setIncludeGuardlist] = useState(
    settings.domainPolicy.includeDefaultGuardlist !== false,
  );

  const [localMockJson, setLocalMockJson] = useState(mockScriptText);
  const [ollamaRuleResult, setOllamaRuleResult] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'ok' | 'err';
    text: string;
  } | null>(null);

  useEffect(() => {
    setModelInput(settings.model);
    setBaseUrlInput(settings.customBaseUrl);
    setAllowlistText(formatDomainListText(settings.domainPolicy.allowlist));
    setBlocklistText(formatDomainListText(settings.domainPolicy.blocklist));
    setGuardlistOverridesText(
      formatDomainListText(settings.domainPolicy.guardlistOverrides),
    );
    setIncludeGuardlist(
      settings.domainPolicy.includeDefaultGuardlist !== false,
    );
  }, [settings]);

  useEffect(() => {
    setLocalMockJson(mockScriptText);
  }, [mockScriptText]);

  useEffect(() => {
    if (vaultStatus) {
      setSelectedVaultMode(vaultStatus.mode);
      setHasStoredKey(vaultStatus.providerIds.includes(settings.providerId));
    }
  }, [vaultStatus, settings.providerId]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void hostPermissions
      .hasProviderPermission(
        settings.providerId,
        settings.customBaseUrl || undefined,
      )
      .then((granted) => {
        if (!cancelled) setHasProviderPerm(granted);
      })
      .catch(() => {
        if (!cancelled) setHasProviderPerm(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, settings.providerId, settings.customBaseUrl, hostPermissions]);

  if (!open) {
    return null;
  }

  const showError = (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    setFeedback({ kind: 'err', text: msg });
  };

  const showOk = (text: string) => {
    setFeedback({ kind: 'ok', text });
  };

  const handleProviderChange = async (providerId: ProviderId) => {
    const nextProfile = getProviderProfile(providerId);
    const nextSettings: SidePanelUiSettings = {
      ...settings,
      providerId,
      model: nextProfile.defaultModel,
      customBaseUrl: '',
    };
    setModelInput(nextProfile.defaultModel);
    setBaseUrlInput('');
    setApiKeyInput('');
    await onUpdateSettings(nextSettings);
    showOk(`Switched provider to ${nextProfile.name}.`);
  };

  const handleSaveProviderConfig = async () => {
    try {
      const nextSettings = {
        ...settings,
        model: modelInput.trim() || activeProfile.defaultModel,
        customBaseUrl: baseUrlInput.trim(),
      };
      await onUpdateSettings(nextSettings);

      if (apiKeyInput.trim().length > 0) {
        await vaultStore.setCredential({
          providerId: settings.providerId,
          apiKey: apiKeyInput.trim(),
          ...(baseUrlInput.trim() ? { baseUrl: baseUrlInput.trim() } : {}),
        });
        setApiKeyInput('');
        await onRefreshVaultStatus();
      }
      showOk('Provider configuration saved.');
    } catch (err) {
      showError(err);
    }
  };

  const handleRemoveKey = async () => {
    try {
      await vaultStore.removeCredential(settings.providerId);
      setApiKeyInput('');
      await onRefreshVaultStatus();
      showOk(`Removed stored credential for ${activeProfile.name}.`);
    } catch (err) {
      showError(err);
    }
  };

  const handleRequestProviderPerm = async () => {
    try {
      const res = await hostPermissions.requestProviderPermission(
        settings.providerId,
        baseUrlInput.trim() || undefined,
      );
      setHasProviderPerm(res.granted);
      await onRefreshPermissions();
      if (res.granted) {
        showOk(`Host permission granted for ${activeProfile.name}.`);
      } else {
        showError(res.error ?? 'Host permission request was declined.');
      }
    } catch (err) {
      showError(err);
    }
  };

  const handleInstallOllamaRule = async () => {
    try {
      const targetUrl = baseUrlInput.trim() || activeProfile.defaultBaseUrl;
      const permRes = await hostPermissions.requestProviderPermission(
        settings.providerId,
        targetUrl,
      );
      setHasProviderPerm(permRes.granted);
      const dnrRes =
        await hostPermissions.installOllamaOriginStripRule(targetUrl);
      if (dnrRes.applied) {
        setOllamaRuleResult(
          `DNR rule #${dnrRes.ruleId} active for ${dnrRes.urlFilter}.`,
        );
        showOk('Ollama localhost Origin-strip DNR rule installed.');
      } else {
        setOllamaRuleResult(dnrRes.error ?? 'Could not install DNR rule.');
      }
    } catch (err) {
      showError(err);
    }
  };

  const handleInitializeVault = async () => {
    try {
      if (!passphraseInput) {
        showError('Enter a vault passphrase.');
        return;
      }
      if (passphraseInput !== confirmPassphraseInput) {
        showError('Passphrases do not match.');
        return;
      }
      await vaultStore.initializeVault(passphraseInput);
      setPassphraseInput('');
      setConfirmPassphraseInput('');
      await onRefreshVaultStatus();
      showOk('Encrypted vault initialized and unlocked.');
    } catch (err) {
      showError(err);
    }
  };

  const handleUnlockVault = async () => {
    try {
      await vaultStore.unlock(passphraseInput);
      setPassphraseInput('');
      await onRefreshVaultStatus();
      showOk('Vault unlocked in session RAM.');
    } catch (err) {
      showError(err);
    }
  };

  const handleLockVault = async () => {
    try {
      await vaultStore.lock();
      await onRefreshVaultStatus();
      showOk('Vault locked; session keys cleared.');
    } catch (err) {
      showError(err);
    }
  };

  const handleApplyVaultMode = async () => {
    try {
      if (selectedVaultMode === 'convenience') {
        if (!convenienceOptIn) {
          showError(
            'Check the explicit warning checkbox before enabling unencrypted convenience mode.',
          );
          return;
        }
        await vaultStore.setMode('convenience', {
          explicitOptIn: true,
          preserveCredentials: true,
          allowUnrestrictedLocalStorage: allowUnrestrictedLocal,
          ...(passphraseInput ? { passphrase: passphraseInput } : {}),
        });
        setNeedsUnrestrictedConsent(false);
      } else if (selectedVaultMode === 'session') {
        await vaultStore.setMode('session', {
          preserveCredentials: true,
          ...(passphraseInput ? { passphrase: passphraseInput } : {}),
        });
      } else {
        if (!passphraseInput) {
          showError('Enter a passphrase to enable encrypted vault mode.');
          return;
        }
        await vaultStore.setMode('vault', {
          passphrase: passphraseInput,
          preserveCredentials: true,
        });
      }
      setPassphraseInput('');
      setConfirmPassphraseInput('');
      await onRefreshVaultStatus();
      showOk(`Vault storage mode set to "${selectedVaultMode}".`);
    } catch (err) {
      if (err instanceof VaultLocalAccessLevelError) {
        setNeedsUnrestrictedConsent(true);
      }
      showError(err);
    }
  };

  const handleSaveDomainPolicy = async () => {
    try {
      await onUpdateSettings({
        ...settings,
        domainPolicy: {
          allowlist: parseDomainListText(allowlistText),
          blocklist: parseDomainListText(blocklistText),
          includeDefaultGuardlist: includeGuardlist,
          guardlistOverrides: parseDomainListText(guardlistOverridesText),
        },
      });
      showOk('Domain policy updated.');
    } catch (err) {
      showError(err);
    }
  };

  const handleToggleAllUrls = async () => {
    try {
      if (hasAllUrls) {
        await hostPermissions.revokeAllUrlsPermission();
        await onRefreshPermissions();
        showOk('Revoked <all_urls> autonomous browsing permission.');
      } else {
        const res = await hostPermissions.requestAllUrlsPermission();
        await onRefreshPermissions();
        if (res.granted) {
          showOk('Granted <all_urls> autonomous browsing permission.');
        } else {
          showError(res.error ?? '<all_urls> permission request declined.');
        }
      }
    } catch (err) {
      showError(err);
    }
  };

  const handleApplyMockScript = async () => {
    try {
      const trimmed = localMockJson.trim();
      if (!trimmed) {
        await onSaveMockScript(null, '');
        showOk('Cleared custom mock script (using default demo turns).');
        return;
      }
      const parsed: unknown = JSON.parse(trimmed);
      if (!isValidMockScript(parsed)) {
        showError('Mock script JSON must have a non-empty "turns" array.');
        return;
      }
      await onSaveMockScript(parsed, trimmed);
      showOk(`Saved mock script (${parsed.turns.length} turn(s)).`);
    } catch (err) {
      showError(err);
    }
  };

  return (
    <aside
      className="settings-drawer"
      aria-label="Settings and Vault"
      data-testid="settings-drawer"
    >
      <header className="drawer-header">
        <h2>Settings &amp; Key Vault</h2>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={onClose}
          data-testid="close-settings-btn"
        >
          Done
        </button>
      </header>

      {feedback ? (
        <div
          className={`feedback-banner ${feedback.kind === 'ok' ? 'feedback-ok' : 'feedback-err'}`}
          role="status"
          data-testid="settings-feedback"
        >
          {feedback.text}
        </div>
      ) : null}

      <div className="drawer-sections">
        <section className="drawer-card">
          <h3>Provider &amp; Model</h3>

          <label className="field">
            <span>Provider</span>
            <select
              className="input"
              value={settings.providerId}
              onChange={(e) =>
                void handleProviderChange(
                  (e.target as HTMLSelectElement).value as ProviderId,
                )
              }
              data-testid="provider-select"
            >
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span>Model</span>
            <input
              type="text"
              className="input"
              value={modelInput}
              onInput={(e) =>
                setModelInput((e.target as HTMLInputElement).value)
              }
              placeholder={activeProfile.defaultModel || 'model-id'}
              data-testid="model-input"
            />
          </label>

          {activeProfile.supportsCustomBaseUrl ? (
            <label className="field">
              <span>
                Base URL{' '}
                {activeProfile.requiresCustomBaseUrl
                  ? '(Required)'
                  : '(Optional override)'}
              </span>
              <input
                type="url"
                className="input"
                value={baseUrlInput}
                onInput={(e) =>
                  setBaseUrlInput((e.target as HTMLInputElement).value)
                }
                placeholder={
                  activeProfile.placeholderBaseUrl ??
                  activeProfile.defaultBaseUrl
                }
                data-testid="base-url-input"
              />
            </label>
          ) : null}

          {settings.providerId !== 'mock' ? (
            <label className="field">
              <span>
                API Key{' '}
                {hasStoredKey ? (
                  <em className="field-hint">(stored in vault)</em>
                ) : activeProfile.requiresApiKey ? (
                  <em className="field-hint">(required)</em>
                ) : (
                  <em className="field-hint">(optional for local)</em>
                )}
              </span>
              <input
                type="password"
                className="input"
                value={apiKeyInput}
                onInput={(e) =>
                  setApiKeyInput((e.target as HTMLInputElement).value)
                }
                placeholder={
                  hasStoredKey ? 'Enter new key to replace...' : 'sk-...'
                }
                autoComplete="off"
                data-testid="api-key-input"
              />
            </label>
          ) : null}

          <div className="btn-row">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void handleSaveProviderConfig()}
              data-testid="save-provider-btn"
            >
              Save Provider
            </button>
            {hasStoredKey ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void handleRemoveKey()}
              >
                Clear Key
              </button>
            ) : null}
            {settings.providerId !== 'mock' ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void handleRequestProviderPerm()}
              >
                {hasProviderPerm ? 'Origin Granted' : 'Grant Origin Access'}
              </button>
            ) : null}
          </div>

          {activeProfile.isLocal && settings.providerId !== 'mock' ? (
            <div className="ollama-helper" data-testid="ollama-helper">
              <div className="helper-title">Local Model Origin Helper</div>
              <p className="helper-desc">
                Local servers reject extension origins unless localhost access
                and an Origin-stripping DNR rule (or <code>OLLAMA_ORIGINS</code>
                ) are configured.
              </p>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void handleInstallOllamaRule()}
                data-testid="install-ollama-dnr-btn"
              >
                Enable Localhost Origin-Strip Rule
              </button>
              {ollamaRuleResult ? (
                <p className="helper-status">{ollamaRuleResult}</p>
              ) : null}
              <pre className="code-block">
                <code>{getOllamaOriginsHint()}</code>
              </pre>
            </div>
          ) : null}

          {settings.providerId === 'mock' ? (
            <div className="mock-helper" data-testid="mock-script-helper">
              <label className="field">
                <span>Mock Script JSON (Session-Only Test/Demo)</span>
                <textarea
                  className="input textarea"
                  rows={4}
                  value={localMockJson}
                  onInput={(e) =>
                    setLocalMockJson((e.target as HTMLTextAreaElement).value)
                  }
                  placeholder='{"turns":[{"toolCalls":[{"name":"read_page","arguments":{}}]}]}'
                  data-testid="mock-script-input"
                />
              </label>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void handleApplyMockScript()}
                data-testid="save-mock-script-btn"
              >
                Apply Mock Script
              </button>
            </div>
          ) : null}
        </section>

        <section className="drawer-card">
          <h3>API Key Vault</h3>
          <div className="vault-status-row" data-testid="vault-status-summary">
            <span className="badge badge-neutral">
              Mode: {vaultStatus?.mode ?? 'vault'}
            </span>
            <span
              className={`badge ${vaultStatus?.locked ? 'badge-warn' : 'badge-ok'}`}
            >
              {vaultStatus?.locked ? 'Locked' : 'Unlocked'}
            </span>
            <span className="badge badge-neutral">
              Keys: {vaultStatus?.providerIds.length ?? 0}
            </span>
          </div>

          {vaultStatus?.mode === 'vault' && !vaultStatus.initialized ? (
            <div className="vault-box">
              <label className="field">
                <span>Create Vault Passphrase</span>
                <input
                  type="password"
                  className="input"
                  value={passphraseInput}
                  onInput={(e) =>
                    setPassphraseInput((e.target as HTMLInputElement).value)
                  }
                  data-testid="vault-passphrase-input"
                />
              </label>
              <label className="field">
                <span>Confirm Passphrase</span>
                <input
                  type="password"
                  className="input"
                  value={confirmPassphraseInput}
                  onInput={(e) =>
                    setConfirmPassphraseInput(
                      (e.target as HTMLInputElement).value,
                    )
                  }
                  data-testid="vault-passphrase-confirm"
                />
              </label>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void handleInitializeVault()}
                data-testid="vault-init-btn"
              >
                Initialize Encrypted Vault
              </button>
            </div>
          ) : null}

          {vaultStatus?.mode === 'vault' && vaultStatus.initialized ? (
            <div className="vault-box">
              {vaultStatus.locked ? (
                <>
                  <label className="field">
                    <span>Unlock Passphrase</span>
                    <input
                      type="password"
                      className="input"
                      value={passphraseInput}
                      onInput={(e) =>
                        setPassphraseInput((e.target as HTMLInputElement).value)
                      }
                      data-testid="vault-unlock-input"
                    />
                  </label>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => void handleUnlockVault()}
                    data-testid="vault-unlock-btn"
                  >
                    Unlock Vault
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void handleLockVault()}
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
              onChange={(e) =>
                setSelectedVaultMode(
                  (e.target as HTMLSelectElement).value as VaultMode,
                )
              }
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

          {selectedVaultMode === 'convenience' ? (
            <div className="warning-box">
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={convenienceOptIn}
                  onChange={(e) =>
                    setConvenienceOptIn((e.target as HTMLInputElement).checked)
                  }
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
                      setAllowUnrestrictedLocal(
                        (e.target as HTMLInputElement).checked,
                      )
                    }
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
                  const mins = Number.parseInt(
                    (e.target as HTMLSelectElement).value,
                    10,
                  );
                  void vaultStore
                    .setAutoLockMinutes(mins)
                    .then(() => onRefreshVaultStatus())
                    .catch(showError);
                }}
              >
                <option value="5">5</option>
                <option value="15">15</option>
                <option value="30">30</option>
                <option value="60">60</option>
                <option value="0">Never</option>
              </select>
            </label>
          </div>
        </section>

        <section className="drawer-card">
          <h3>Domain Policy &amp; Autonomous Access</h3>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={includeGuardlist}
              onChange={(e) =>
                setIncludeGuardlist((e.target as HTMLInputElement).checked)
              }
              data-testid="guardlist-checkbox"
            />
            <span>
              Enable default guardlist (blocks banking, password managers, IdPs)
            </span>
          </label>

          <label className="field">
            <span>Allowed Domains (empty = allow any non-blocked site)</span>
            <textarea
              className="input textarea"
              rows={2}
              value={allowlistText}
              onInput={(e) =>
                setAllowlistText((e.target as HTMLTextAreaElement).value)
              }
              placeholder="example.com&#10;localhost"
              data-testid="allowlist-input"
            />
          </label>

          <label className="field">
            <span>Blocked Domains</span>
            <textarea
              className="input textarea"
              rows={2}
              value={blocklistText}
              onInput={(e) =>
                setBlocklistText((e.target as HTMLTextAreaElement).value)
              }
              placeholder="internal.corp.example"
              data-testid="blocklist-input"
            />
          </label>

          <label className="field">
            <span>Guardlist Overrides (explicit opt-in)</span>
            <textarea
              className="input textarea"
              rows={2}
              value={guardlistOverridesText}
              onInput={(e) =>
                setGuardlistOverridesText(
                  (e.target as HTMLTextAreaElement).value,
                )
              }
              placeholder="accounts.google.com"
            />
          </label>

          <div className="btn-row">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void handleSaveDomainPolicy()}
              data-testid="save-domain-policy-btn"
            >
              Save Domain Policy
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void handleToggleAllUrls()}
              data-testid="toggle-all-urls-btn"
            >
              {hasAllUrls
                ? 'Revoke <all_urls> Access'
                : 'Enable <all_urls> Autonomous Mode'}
            </button>
          </div>
        </section>
      </div>
    </aside>
  );
}
