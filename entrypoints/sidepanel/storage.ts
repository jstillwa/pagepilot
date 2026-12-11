import { browser } from 'wxt/browser';
import {
  isValidMockScript,
  type MockScript,
  validateProviderUrl,
} from '../../src/llm/types';
import {
  getProviderProfile,
  isProviderId,
  type ProviderId,
} from '../../src/providers/registry';
import type { DomainPolicyConfig } from '../../src/safety/domain-policy';
import { isPlainObject } from '../../src/shared/guards';
import {
  VaultLockedError,
  type VaultStatus,
  type VaultStore,
} from '../../src/vault/vault-store';

export const DISCLOSURE_STORAGE_KEY = 'byok_disclosure_accepted_v1';
export const UI_SETTINGS_STORAGE_KEY = 'byok_ui_settings_v1';
export const MOCK_SCRIPT_SESSION_KEY = 'byok_mock_script_override';

export interface SidePanelUiSettings {
  readonly providerId: ProviderId;
  readonly model: string;
  readonly customBaseUrl: string;
  readonly domainPolicy: DomainPolicyConfig;
  readonly maxTurns: number;
}

// Re-export for SettingsDrawer until W3-B migrates its import to src/llm/types.
export { isValidMockScript };

let memoryMockScriptOverride: MockScript | undefined;

export function getDefaultUiSettings(): SidePanelUiSettings {
  const defaultProvider: ProviderId = 'openai-responses';
  const profile = getProviderProfile(defaultProvider);
  return {
    providerId: defaultProvider,
    model: profile.defaultModel,
    customBaseUrl: '',
    domainPolicy: {
      allowlist: [],
      blocklist: [],
      includeDefaultGuardlist: true,
      guardlistOverrides: [],
    },
    maxTurns: 20,
  };
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function parseDomainListText(raw: string): string[] {
  return normalizeStringArray(raw.split(/[\n,]+/));
}

export function formatDomainListText(entries?: readonly string[]): string {
  return entries?.join('\n') ?? '';
}

export interface SaveUiSettingsOptions {
  readonly apiKey?: string;
  readonly apiKeys?: readonly string[];
  readonly vaultStore?: VaultStore;
  readonly requireUnlockedForCustomBaseUrl?: boolean;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function collectNonEmptySecrets(
  apiKeyOrKeys?: string | readonly string[],
): string[] {
  const rawList = Array.isArray(apiKeyOrKeys)
    ? apiKeyOrKeys
    : typeof apiKeyOrKeys === 'string'
      ? [apiKeyOrKeys]
      : [];
  const unique = new Set<string>();
  for (const item of rawList) {
    if (typeof item === 'string' && item.trim().length > 0) {
      unique.add(item);
    }
  }
  return [...unique];
}

function urlContainsSecret(parsed: URL, secret: string): boolean {
  const lowerSecret = secret.toLowerCase();
  const lowerHost = parsed.hostname.toLowerCase();
  const hostLabels = lowerHost.split('.').filter(Boolean);
  if (
    hostLabels.includes(lowerSecret) ||
    (secret.length >= 3 && lowerHost.includes(lowerSecret))
  ) {
    return true;
  }

  for (const rawCred of [parsed.username, parsed.password]) {
    if (!rawCred) continue;
    if (
      rawCred === secret ||
      decodeURIComponentSafe(rawCred) === secret ||
      (secret.length >= 3 &&
        (rawCred.includes(secret) ||
          decodeURIComponentSafe(rawCred).includes(secret)))
    ) {
      return true;
    }
  }

  for (const val of parsed.searchParams.values()) {
    if (val === secret || (secret.length >= 3 && val.includes(secret))) {
      return true;
    }
  }

  const hashValue = parsed.hash.startsWith('#')
    ? parsed.hash.slice(1)
    : parsed.hash;
  if (hashValue === secret || decodeURIComponentSafe(hashValue) === secret) {
    return true;
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  for (const seg of segments) {
    if (seg === secret || decodeURIComponentSafe(seg) === secret) {
      return true;
    }
  }

  if (secret.length >= 3) {
    const encodedSecret = encodeURIComponent(secret);
    const haystack = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    const decodedHaystack = decodeURIComponentSafe(haystack);
    if (
      haystack.includes(secret) ||
      haystack.includes(encodedSecret) ||
      decodedHaystack.includes(secret)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Validates and normalizes a user-configured provider base URL before it is
 * persisted to browser.storage.local (INV-004). Rejects embedded credentials,
 * secret-bearing query params, disallowed schemes, or URLs containing any
 * provided API key/secret in hostname, credentials, path, query, or hash.
 */
export function validateCustomBaseUrl(
  rawUrl: string,
  apiKeyOrKeys?: string | readonly string[],
): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return '';
  }
  const secrets = collectNonEmptySecrets(apiKeyOrKeys);
  const parsed = validateProviderUrl(trimmed);
  for (const secret of secrets) {
    if (urlContainsSecret(parsed, secret)) {
      throw new Error(
        'Provider URL must not embed an API key or secret in hostname, path, query, or hash.',
      );
    }
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${normalizedPath}`;
}

function sanitizeUiSettings(
  raw: unknown,
  options: { strictBaseUrl?: boolean; apiKeys?: readonly string[] } = {},
): SidePanelUiSettings {
  const defaults = getDefaultUiSettings();
  if (!isPlainObject(raw)) {
    return defaults;
  }
  const providerId: ProviderId =
    typeof raw.providerId === 'string' && isProviderId(raw.providerId)
      ? raw.providerId
      : defaults.providerId;
  const profile = getProviderProfile(providerId);

  const model =
    typeof raw.model === 'string' && raw.model.trim().length > 0
      ? raw.model.trim()
      : profile.defaultModel;

  const rawBaseUrl =
    typeof raw.customBaseUrl === 'string' ? raw.customBaseUrl.trim() : '';
  let customBaseUrl = '';
  if (rawBaseUrl.length > 0) {
    try {
      customBaseUrl = validateCustomBaseUrl(rawBaseUrl, options.apiKeys);
    } catch (err) {
      if (options.strictBaseUrl) throw err;
    }
  }

  const rawPolicy = isPlainObject(raw.domainPolicy) ? raw.domainPolicy : {};
  const domainPolicy: DomainPolicyConfig = {
    allowlist: normalizeStringArray(rawPolicy.allowlist),
    blocklist: normalizeStringArray(rawPolicy.blocklist),
    includeDefaultGuardlist: rawPolicy.includeDefaultGuardlist !== false,
    guardlistOverrides: normalizeStringArray(rawPolicy.guardlistOverrides),
  };

  const maxTurns =
    typeof raw.maxTurns === 'number' &&
    Number.isInteger(raw.maxTurns) &&
    raw.maxTurns >= 1 &&
    raw.maxTurns <= 100
      ? raw.maxTurns
      : defaults.maxTurns;

  return {
    providerId,
    model,
    customBaseUrl,
    domainPolicy,
    maxTurns,
  };
}

export async function loadDisclosureAccepted(): Promise<boolean> {
  try {
    const res = await browser.storage.local.get(DISCLOSURE_STORAGE_KEY);
    const record = res[DISCLOSURE_STORAGE_KEY];
    return isPlainObject(record) && record.accepted === true;
  } catch {
    return false;
  }
}

export async function saveDisclosureAccepted(accepted: boolean): Promise<void> {
  await browser.storage.local.set({
    [DISCLOSURE_STORAGE_KEY]: {
      accepted,
      acceptedAt: Date.now(),
    },
  });
}

export async function loadUiSettings(): Promise<SidePanelUiSettings> {
  try {
    const res = await browser.storage.local.get(UI_SETTINGS_STORAGE_KEY);
    return sanitizeUiSettings(res[UI_SETTINGS_STORAGE_KEY], {
      strictBaseUrl: false,
    });
  } catch {
    return getDefaultUiSettings();
  }
}

async function resolveSecretCheckKeys(
  customBaseUrl: string,
  options: SaveUiSettingsOptions,
): Promise<string[]> {
  const secrets = collectNonEmptySecrets([
    ...(options.apiKey ? [options.apiKey] : []),
    ...(options.apiKeys ?? []),
  ]);
  if (customBaseUrl.trim().length === 0 || !options.vaultStore) {
    return secrets;
  }

  const status = await options.vaultStore.getStatus();
  if (status.locked) {
    if (
      options.requireUnlockedForCustomBaseUrl ||
      (status.mode === 'vault' && status.initialized)
    ) {
      throw new VaultLockedError(
        'Unlock the key vault before saving a custom base URL so stored API keys can be checked.',
      );
    }
    return secrets;
  }

  for (const pid of status.providerIds) {
    const cred = await options.vaultStore.getCredential(pid);
    if (!cred) continue;
    if (cred.apiKey) secrets.push(cred.apiKey);
    if (cred.headers) {
      for (const val of Object.values(cred.headers)) {
        if (val) secrets.push(val);
      }
    }
  }
  return collectNonEmptySecrets(secrets);
}

export async function saveUiSettings(
  settings: SidePanelUiSettings,
  options: SaveUiSettingsOptions = {},
): Promise<SidePanelUiSettings> {
  const rawBaseUrl =
    typeof settings.customBaseUrl === 'string' ? settings.customBaseUrl : '';
  const apiKeys = await resolveSecretCheckKeys(rawBaseUrl, options);
  const sanitized = sanitizeUiSettings(settings, {
    strictBaseUrl: true,
    apiKeys,
  });
  await browser.storage.local.set({ [UI_SETTINGS_STORAGE_KEY]: sanitized });
  return sanitized;
}

export async function loadMockScriptOverride(): Promise<
  MockScript | undefined
> {
  const sessionStorage = browser.storage?.session;
  if (!sessionStorage) {
    return memoryMockScriptOverride;
  }
  try {
    const res = await sessionStorage.get(MOCK_SCRIPT_SESSION_KEY);
    const candidate = res[MOCK_SCRIPT_SESSION_KEY];
    return isValidMockScript(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

export async function saveMockScriptOverride(
  script: MockScript | null,
): Promise<void> {
  const sessionStorage = browser.storage?.session;
  if (!sessionStorage) {
    memoryMockScriptOverride = script ?? undefined;
    return;
  }
  if (!script) {
    await sessionStorage.remove?.(MOCK_SCRIPT_SESSION_KEY);
    return;
  }
  await sessionStorage.set({ [MOCK_SCRIPT_SESSION_KEY]: script });
}

export interface PanelState {
  settings: SidePanelUiSettings;
  vaultStatus: VaultStatus | null;
  mockOverride?: MockScript;
  mockText: string;
}

export function createDefaultPanelState(): PanelState {
  return { settings: getDefaultUiSettings(), vaultStatus: null, mockText: '' };
}

export async function loadInitialSidePanelState(
  vaultStore: VaultStore,
  initialDisclosureAccepted?: boolean,
): Promise<PanelState & { disclosureAccepted: boolean }> {
  const [disclosureAccepted, settings, mockOverride, vaultStatus] =
    await Promise.all([
      initialDisclosureAccepted !== undefined
        ? Promise.resolve(initialDisclosureAccepted)
        : loadDisclosureAccepted(),
      loadUiSettings(),
      loadMockScriptOverride(),
      vaultStore.getStatus().catch(() => null),
    ]);
  return {
    disclosureAccepted,
    settings,
    vaultStatus,
    mockOverride,
    mockText: mockOverride ? JSON.stringify(mockOverride, null, 2) : '',
  };
}
