import { useEffect, useState } from 'preact/hooks';
import type { HostPermissionManager } from '../../../../src/permissions/host-permissions';
import {
  getProviderProfile,
  isProviderId,
  listProviderProfiles,
  type ProviderId,
} from '../../../../src/providers/registry';
import { getErrorMessage } from '../../../../src/shared/errors';
import {
  VaultReauthRequiredError,
  type VaultStatus,
  type VaultStore,
} from '../../../../src/vault/vault-store';
import {
  resolveSecretCheckKeys,
  type SaveUiSettingsOptions,
  type SidePanelUiSettings,
  validateCustomBaseUrl,
} from '../../storage';
import { MockScriptHelper } from './MockScriptHelper';
import { OllamaOriginHelper } from './OllamaOriginHelper';

const PROVIDER_PROFILES = listProviderProfiles();
const BASE_URL_PLACEHOLDERS: Partial<Record<ProviderId, string>> = {
  'azure-foundry': 'https://your-resource.services.ai.azure.com/openai/v1',
  'custom-openai': 'https://api.example.com/v1',
};

type ReauthAction =
  | { action: 'save'; providerId: ProviderId; apiKey: string; baseUrl?: string }
  | { action: 'remove'; providerId: ProviderId };

export interface ProviderConfigSectionProps {
  settings: SidePanelUiSettings;
  onUpdateSettings: (
    next: SidePanelUiSettings,
    options?: SaveUiSettingsOptions,
  ) => Promise<void>;
  vaultStore: VaultStore;
  vaultStatus: VaultStatus | null;
  onRefreshVaultStatus: () => Promise<void>;
  hostPermissions: HostPermissionManager;
  onRefreshPermissions: () => Promise<void>;
  onFeedback: (kind: 'ok' | 'err', text: string) => void;
}

function VaultReauthForm({
  onConfirm,
  onCancel,
}: {
  onConfirm: (pass: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [pass, setPass] = useState('');
  return (
    <form
      className="vault-box"
      data-testid="vault-reauth-form"
      onSubmit={(e) => {
        e.preventDefault();
        void onConfirm(pass).then(() => setPass(''));
      }}
    >
      <label className="field">
        <span>Re-enter Vault Passphrase to Persist Credential Change</span>
        <input
          type="password"
          className="input"
          value={pass}
          data-testid="vault-reauth-input"
          onInput={(e) => setPass(e.currentTarget.value)}
        />
      </label>
      <div className="btn-row">
        <button
          type="submit"
          className="btn btn-primary btn-sm"
          data-testid="vault-reauth-submit"
        >
          Confirm &amp; Persist
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

export function ProviderConfigSection(props: ProviderConfigSectionProps) {
  const { settings, vaultStore, vaultStatus, hostPermissions, onFeedback } =
    props;
  const activeProfile = getProviderProfile(settings.providerId);
  const hasStoredKey =
    vaultStatus?.providerIds.includes(settings.providerId) ?? false;
  const isReal = settings.providerId !== 'mock';

  const [modelInput, setModelInput] = useState(settings.model);
  const [baseUrlInput, setBaseUrlInput] = useState(settings.customBaseUrl);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [hasPerm, setHasPerm] = useState(false);
  const [reauth, setReauth] = useState<ReauthAction | null>(null);

  useEffect(() => {
    setModelInput(settings.model);
    setBaseUrlInput(settings.customBaseUrl);
  }, [settings.model, settings.customBaseUrl]);

  useEffect(() => {
    setReauth(null);
  }, [settings.providerId, vaultStatus?.locked, vaultStatus?.mode]);

  useEffect(() => {
    let cancelled = false;
    void hostPermissions
      .hasProviderPermission(
        settings.providerId,
        settings.customBaseUrl || undefined,
      )
      .then((granted) => !cancelled && setHasPerm(granted))
      .catch(() => !cancelled && setHasPerm(false));
    return () => {
      cancelled = true;
    };
  }, [settings.providerId, settings.customBaseUrl, hostPermissions]);

  const runTask = async (fn: () => Promise<void>, fallback: string) => {
    try {
      await fn();
    } catch (err) {
      onFeedback('err', getErrorMessage(err, 240, fallback));
    }
  };

  const executeCredAction = async (
    act: ReauthAction,
    okText: string,
    passphrase?: string,
  ) => {
    const opts = passphrase ? { passphrase } : undefined;
    try {
      await (act.action === 'save'
        ? vaultStore.setCredential(
            {
              providerId: act.providerId,
              apiKey: act.apiKey,
              ...(act.baseUrl ? { baseUrl: act.baseUrl } : {}),
            },
            opts,
          )
        : vaultStore.removeCredential(act.providerId, opts));
      setApiKeyInput('');
      setReauth(null);
      await props.onRefreshVaultStatus();
      onFeedback('ok', okText);
    } catch (err) {
      if (!passphrase && err instanceof VaultReauthRequiredError) {
        setReauth(act);
        return onFeedback('err', err.message);
      }
      throw err;
    }
  };

  const handleProviderChange = (providerId: ProviderId) => {
    const next = getProviderProfile(providerId);
    setModelInput(next.defaultModel);
    setBaseUrlInput('');
    setApiKeyInput('');
    setReauth(null);
    return runTask(async () => {
      await props.onUpdateSettings({
        ...settings,
        providerId,
        model: next.defaultModel,
        customBaseUrl: '',
      });
      onFeedback('ok', `Switched provider to ${next.name}.`);
    }, 'Could not switch provider.');
  };

  const handleSave = () =>
    runTask(async () => {
      const key = apiKeyInput.trim();
      const url = baseUrlInput.trim();
      const secrets = await resolveSecretCheckKeys(url, {
        apiKey: key || undefined,
        vaultStore,
      });
      const cleanUrl = validateCustomBaseUrl(url, secrets);
      await props.onUpdateSettings(
        {
          ...settings,
          model: modelInput.trim() || activeProfile.defaultModel,
          customBaseUrl: cleanUrl,
        },
        { apiKey: key || undefined, apiKeys: secrets },
      );
      setBaseUrlInput(cleanUrl);
      if (!key) return onFeedback('ok', 'Provider configuration saved.');
      await executeCredAction(
        {
          action: 'save',
          providerId: settings.providerId,
          apiKey: key,
          baseUrl: cleanUrl || undefined,
        },
        'Provider configuration saved.',
      );
    }, 'Could not save provider configuration.');

  const handleRemoveKey = () =>
    runTask(
      () =>
        executeCredAction(
          { action: 'remove', providerId: settings.providerId },
          `Removed stored credential for ${activeProfile.name}.`,
        ),
      'Could not remove key.',
    );

  const handleConfirmReauth = (passphrase: string) => {
    if (!reauth) return Promise.resolve();
    if (!passphrase) {
      onFeedback(
        'err',
        'Enter your vault passphrase to persist credential changes.',
      );
      return Promise.resolve();
    }
    return runTask(
      () =>
        executeCredAction(
          reauth,
          reauth.action === 'save'
            ? 'Provider credential encrypted and saved.'
            : `Removed stored credential for ${activeProfile.name}.`,
          passphrase,
        ),
      'Re-authentication failed.',
    );
  };

  const handleRequestPerm = () =>
    runTask(async () => {
      const cleanUrl = baseUrlInput.trim()
        ? validateCustomBaseUrl(baseUrlInput, apiKeyInput.trim() || undefined)
        : undefined;
      const res = await hostPermissions.requestProviderPermission(
        settings.providerId,
        cleanUrl,
      );
      setHasPerm(res.granted);
      await props.onRefreshPermissions();
      onFeedback(
        res.granted ? 'ok' : 'err',
        res.granted
          ? `Host permission granted for ${activeProfile.name}.`
          : (res.error ?? 'Host permission request was declined.'),
      );
    }, 'Permission error.');

  const apiKeyHint = hasStoredKey
    ? '(stored in vault)'
    : activeProfile.requiresApiKey
      ? '(required)'
      : '(optional for local)';

  return (
    <section className="drawer-card">
      <h3>Provider &amp; Model</h3>
      <label className="field">
        <span>Provider</span>
        <select
          className="input"
          value={settings.providerId}
          data-testid="provider-select"
          onChange={(e) => {
            if (isProviderId(e.currentTarget.value))
              void handleProviderChange(e.currentTarget.value);
          }}
        >
          {PROVIDER_PROFILES.map((p) => (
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
          placeholder={activeProfile.defaultModel || 'model-id'}
          data-testid="model-input"
          onInput={(e) => setModelInput(e.currentTarget.value)}
        />
      </label>
      {isReal ? (
        <>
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
              data-testid="base-url-input"
              placeholder={
                BASE_URL_PLACEHOLDERS[settings.providerId] ??
                activeProfile.defaultBaseUrl
              }
              onInput={(e) => setBaseUrlInput(e.currentTarget.value)}
            />
          </label>
          <label className="field">
            <span>
              API Key <em className="field-hint">{apiKeyHint}</em>
            </span>
            <input
              type="password"
              className="input"
              value={apiKeyInput}
              autoComplete="off"
              data-testid="api-key-input"
              placeholder={
                hasStoredKey ? 'Enter new key to replace...' : 'sk-...'
              }
              onInput={(e) => setApiKeyInput(e.currentTarget.value)}
            />
          </label>
        </>
      ) : null}
      <div className="btn-row">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          data-testid="save-provider-btn"
          onClick={() => void handleSave()}
        >
          Save Provider
        </button>
        {hasStoredKey ? (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid="remove-key-btn"
            onClick={() => void handleRemoveKey()}
          >
            Clear Key
          </button>
        ) : null}
        {isReal ? (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void handleRequestPerm()}
          >
            {hasPerm ? 'Origin Granted' : 'Grant Origin Access'}
          </button>
        ) : null}
      </div>
      {reauth ? (
        <VaultReauthForm
          onConfirm={handleConfirmReauth}
          onCancel={() => setReauth(null)}
        />
      ) : null}
      {activeProfile.isLocal && isReal ? (
        <OllamaOriginHelper
          providerId={settings.providerId}
          defaultBaseUrl={activeProfile.defaultBaseUrl}
          baseUrlInput={baseUrlInput}
          apiKeyInput={apiKeyInput}
          hostPermissions={hostPermissions}
          onPermissionGranted={setHasPerm}
          onRefreshPermissions={props.onRefreshPermissions}
          onFeedback={onFeedback}
        />
      ) : null}
      {!isReal ? <MockScriptHelper onFeedback={onFeedback} /> : null}
    </section>
  );
}
