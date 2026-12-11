import { browser } from 'wxt/browser';
import { type MockScript, validateProviderUrl } from '../../src/llm/types';
import {
  getProviderProfile,
  isProviderId,
  normalizeProviderBaseUrl,
  type ProviderId,
} from '../../src/providers/registry';
import type { DomainPolicyConfig } from '../../src/safety/domain-policy';

export const DISCLOSURE_STORAGE_KEY = 'byok_disclosure_accepted_v1';
export const UI_SETTINGS_STORAGE_KEY = 'byok_ui_settings_v1';
export const MOCK_SCRIPT_SESSION_KEY = 'byok_mock_script_override';

export interface DisclosureRecord {
  readonly accepted: boolean;
  readonly acceptedAt: number;
}

export interface SidePanelUiSettings {
  readonly providerId: ProviderId;
  readonly model: string;
  readonly customBaseUrl: string;
  readonly domainPolicy: DomainPolicyConfig;
  readonly maxTurns: number;
}

export interface StorageAreaGetterSetter {
  get(
    keys?: string | string[] | Record<string, unknown> | null,
  ): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove?(keys: string | string[]): Promise<void>;
}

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
  return raw
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function formatDomainListText(entries?: readonly string[]): string {
  if (!entries || entries.length === 0) return '';
  return entries.join('\n');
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
  validateProviderUrl(trimmed, apiKey);
  return normalizeProviderBaseUrl(trimmed);
}

function sanitizeUiSettings(
  raw: unknown,
  options: { strictBaseUrl?: boolean; apiKey?: string } = {},
): SidePanelUiSettings {
  const defaults = getDefaultUiSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults;
  }
  const obj = raw as Record<string, unknown>;
  const providerId: ProviderId =
    typeof obj.providerId === 'string' && isProviderId(obj.providerId)
      ? obj.providerId
      : defaults.providerId;
  const profile = getProviderProfile(providerId);

  const model =
    typeof obj.model === 'string' && obj.model.trim().length > 0
      ? obj.model.trim()
      : profile.defaultModel;

  const rawBaseUrl =
    typeof obj.customBaseUrl === 'string' ? obj.customBaseUrl.trim() : '';
  let customBaseUrl = '';
  if (rawBaseUrl.length > 0) {
    if (options.strictBaseUrl) {
      customBaseUrl = validateCustomBaseUrl(rawBaseUrl, options.apiKey);
    } else {
      try {
        customBaseUrl = validateCustomBaseUrl(rawBaseUrl, options.apiKey);
      } catch {
        customBaseUrl = '';
      }
    }
  }

  const rawPolicy =
    obj.domainPolicy &&
    typeof obj.domainPolicy === 'object' &&
    !Array.isArray(obj.domainPolicy)
      ? (obj.domainPolicy as Record<string, unknown>)
      : {};

  const domainPolicy: DomainPolicyConfig = {
    allowlist: normalizeStringArray(rawPolicy.allowlist),
    blocklist: normalizeStringArray(rawPolicy.blocklist),
    includeDefaultGuardlist: rawPolicy.includeDefaultGuardlist !== false,
    guardlistOverrides: normalizeStringArray(rawPolicy.guardlistOverrides),
  };

  const maxTurns =
    typeof obj.maxTurns === 'number' &&
    Number.isInteger(obj.maxTurns) &&
    obj.maxTurns >= 1 &&
    obj.maxTurns <= 100
      ? obj.maxTurns
      : defaults.maxTurns;

  return {
    providerId,
    model,
    customBaseUrl,
    domainPolicy,
    maxTurns,
  };
}

export async function loadDisclosureAccepted(
  storage: StorageAreaGetterSetter = browser.storage.local,
): Promise<boolean> {
  try {
    const res = await storage.get(DISCLOSURE_STORAGE_KEY);
    const record = res[DISCLOSURE_STORAGE_KEY];
    return Boolean(
      record &&
        typeof record === 'object' &&
        (record as Partial<DisclosureRecord>).accepted === true,
    );
  } catch {
    return false;
  }
}

export async function saveDisclosureAccepted(
  accepted: boolean,
  storage: StorageAreaGetterSetter = browser.storage.local,
): Promise<void> {
  await storage.set({
    [DISCLOSURE_STORAGE_KEY]: {
      accepted,
      acceptedAt: Date.now(),
    } satisfies DisclosureRecord,
  });
}

export async function loadUiSettings(
  storage: StorageAreaGetterSetter = browser.storage.local,
): Promise<SidePanelUiSettings> {
  try {
    const res = await storage.get(UI_SETTINGS_STORAGE_KEY);
    return sanitizeUiSettings(res[UI_SETTINGS_STORAGE_KEY], {
      strictBaseUrl: false,
    });
  } catch {
    return getDefaultUiSettings();
  }
}

export async function saveUiSettings(
  settings: SidePanelUiSettings,
  storage: StorageAreaGetterSetter = browser.storage.local,
  options: { apiKey?: string } = {},
): Promise<SidePanelUiSettings> {
  const sanitized = sanitizeUiSettings(settings, {
    strictBaseUrl: true,
    apiKey: options.apiKey,
  });
  await storage.set({ [UI_SETTINGS_STORAGE_KEY]: sanitized });
  return sanitized;
}

export function isValidMockScript(value: unknown): value is MockScript {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return Array.isArray(obj.turns) && obj.turns.length > 0;
}

export async function loadMockScriptOverride(
  sessionStorage: StorageAreaGetterSetter | undefined = browser.storage
    ?.session,
): Promise<MockScript | undefined> {
  if (!sessionStorage) return undefined;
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
  sessionStorage: StorageAreaGetterSetter | undefined = browser.storage
    ?.session,
): Promise<void> {
  if (!sessionStorage) return;
  if (!script) {
    await sessionStorage.remove?.(MOCK_SCRIPT_SESSION_KEY);
    return;
  }
  await sessionStorage.set({ [MOCK_SCRIPT_SESSION_KEY]: script });
}
