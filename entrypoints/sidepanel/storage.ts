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
import type { VaultStatus, VaultStore } from '../../src/vault/vault-store';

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

/**
 * Validates and normalizes a user-configured provider base URL before it is
 * persisted to browser.storage.local (INV-004). Rejects embedded credentials,
 * secret-bearing query params, disallowed schemes, or URLs containing apiKey.
 */
export function validateCustomBaseUrl(rawUrl: string, apiKey?: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return '';
  }
  const parsed = validateProviderUrl(trimmed, apiKey);
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${normalizedPath}`;
}

function sanitizeUiSettings(
  raw: unknown,
  options: { strictBaseUrl?: boolean; apiKey?: string } = {},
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
      customBaseUrl = validateCustomBaseUrl(rawBaseUrl, options.apiKey);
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

export async function saveUiSettings(
  settings: SidePanelUiSettings,
  options: { apiKey?: string } = {},
): Promise<SidePanelUiSettings> {
  const sanitized = sanitizeUiSettings(settings, {
    strictBaseUrl: true,
    apiKey: options.apiKey,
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
