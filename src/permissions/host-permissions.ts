import { type Browser, browser } from 'wxt/browser';
import {
  getProviderOriginPattern,
  normalizeProviderBaseUrl,
  type ProviderId,
  toOriginMatchPattern,
} from '../providers/registry';

export const ALL_URLS_ORIGIN = '<all_urls>';
export const OLLAMA_ORIGIN_STRIP_RULE_ID = 9001;

export interface PermissionGrantResult {
  granted: boolean;
  origins: string[];
  error?: string;
}

export interface RemovedPermissionsEvent {
  origins: string[];
  permissions: string[];
  includesAllUrls: boolean;
}

export interface OllamaDnrResult {
  applied: boolean;
  ruleId: number;
  urlFilter: string;
  fallbackHint: string;
  error?: string;
}

export interface PermissionsLike {
  contains(permissions: Browser.permissions.Permissions): Promise<boolean>;
  request(permissions: Browser.permissions.Permissions): Promise<boolean>;
  remove(permissions: Browser.permissions.Permissions): Promise<boolean>;
  getAll(): Promise<Browser.permissions.Permissions>;
  onRemoved: {
    addListener(
      callback: (permissions: Browser.permissions.Permissions) => void,
    ): void;
    removeListener(
      callback: (permissions: Browser.permissions.Permissions) => void,
    ): void;
  };
}

export interface DeclarativeNetRequestLike {
  updateDynamicRules(options: {
    removeRuleIds?: number[];
    addRules?: Browser.declarativeNetRequest.Rule[];
  }): Promise<void>;
  getDynamicRules?(filter?: {
    ruleIds?: number[];
  }): Promise<Browser.declarativeNetRequest.Rule[]>;
}

export interface RuntimeLike {
  getURL(path: string): string;
}

export interface HostPermissionDependencies {
  permissions?: PermissionsLike;
  declarativeNetRequest?: DeclarativeNetRequestLike;
  runtime?: RuntimeLike;
}

function getSanitizedErrorMessage(err: unknown): string {
  if (err instanceof Error && typeof err.message === 'string' && err.message) {
    return err.message.slice(0, 200);
  }
  return 'Operation failed';
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '[::1]' ||
    normalized === '::1'
  );
}

export function getOllamaOriginsHint(extensionOrigin?: string): string {
  const originsValue =
    extensionOrigin &&
    /^(chrome-extension|moz-extension):\/\/[A-Za-z0-9._-]+$/.test(
      extensionOrigin,
    )
      ? `${extensionOrigin},chrome-extension://*,moz-extension://*`
      : 'chrome-extension://*,moz-extension://*';

  return [
    'Ollama blocked the browser extension request (HTTP 403).',
    `Start or configure Ollama with OLLAMA_ORIGINS="${originsValue}"`,
    'Examples:',
    `  macOS/Linux: OLLAMA_ORIGINS="${originsValue}" ollama serve`,
    `  systemd:     Environment="OLLAMA_ORIGINS=${originsValue}"`,
  ].join('\n');
}

export function extractExtensionInitiatorDomain(
  extensionOriginOrUrl?: string,
): string {
  const raw = extensionOriginOrUrl ?? browser.runtime.getURL('/');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Extension origin is not a valid URL.');
  }
  if (
    parsed.protocol !== 'chrome-extension:' &&
    parsed.protocol !== 'moz-extension:' &&
    parsed.protocol !== 'extension:'
  ) {
    throw new Error(
      `Unsupported extension initiator protocol "${parsed.protocol}".`,
    );
  }
  if (!parsed.hostname) {
    throw new Error('Extension origin must include a hostname.');
  }
  return parsed.hostname;
}

export function buildOllamaOriginStripRule(
  baseUrl = 'http://localhost:11434/v1',
  ruleId = OLLAMA_ORIGIN_STRIP_RULE_ID,
  extensionOrigin?: string,
): Browser.declarativeNetRequest.Rule {
  if (!Number.isInteger(ruleId) || ruleId < 1) {
    throw new Error('DNR rule ID must be an integer >= 1.');
  }

  const normalized = normalizeProviderBaseUrl(baseUrl);
  const parsed = new URL(normalized);
  if (!isLoopbackHostname(parsed.hostname)) {
    throw new Error(
      `Refusing to strip Origin header for non-loopback host "${parsed.hostname}".`,
    );
  }

  const initiatorDomain = extractExtensionInitiatorDomain(extensionOrigin);

  return {
    id: ruleId,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        {
          header: 'Origin',
          operation: 'remove',
        },
      ],
    },
    condition: {
      urlFilter: `|${parsed.origin}/*`,
      initiatorDomains: [initiatorDomain],
      resourceTypes: ['xmlhttprequest'],
    },
  };
}

export function isAllowedOriginMatchPattern(pattern: string): boolean {
  return (
    pattern === ALL_URLS_ORIGIN || /^https?:\/\/[^/*\s]+\/\*$/.test(pattern)
  );
}

export class HostPermissionManager {
  private readonly permissions: PermissionsLike;
  private readonly declarativeNetRequest?: DeclarativeNetRequestLike;
  private readonly runtime: RuntimeLike;

  constructor(deps: HostPermissionDependencies = {}) {
    this.permissions = deps.permissions ?? browser.permissions;
    this.declarativeNetRequest =
      deps.declarativeNetRequest ?? browser.declarativeNetRequest;
    this.runtime = deps.runtime ?? browser.runtime;
  }

  async hasOriginPermission(originPattern: string): Promise<boolean> {
    try {
      return await this.permissions.contains({ origins: [originPattern] });
    } catch {
      return false;
    }
  }

  async requestOriginPermission(
    originPattern: string,
  ): Promise<PermissionGrantResult> {
    if (!isAllowedOriginMatchPattern(originPattern)) {
      return {
        granted: false,
        origins: [originPattern],
        error: 'Invalid or disallowed host permission pattern.',
      };
    }
    try {
      const granted = await this.permissions.request({
        origins: [originPattern],
      });
      return {
        granted,
        origins: [originPattern],
      };
    } catch (err) {
      return {
        granted: false,
        origins: [originPattern],
        error: getSanitizedErrorMessage(err),
      };
    }
  }

  async removeOriginPermission(originPattern: string): Promise<boolean> {
    try {
      return await this.permissions.remove({ origins: [originPattern] });
    } catch {
      return false;
    }
  }

  async hasUrlPermission(url: string): Promise<boolean> {
    const pattern = toOriginMatchPattern(url);
    return this.hasOriginPermission(pattern);
  }

  async requestUrlPermission(url: string): Promise<PermissionGrantResult> {
    const pattern = toOriginMatchPattern(url);
    return this.requestOriginPermission(pattern);
  }

  async hasProviderPermission(
    providerId: ProviderId,
    customBaseUrl?: string,
  ): Promise<boolean> {
    const pattern = getProviderOriginPattern(providerId, customBaseUrl);
    if (!pattern) {
      return providerId === 'mock';
    }
    return this.hasOriginPermission(pattern);
  }

  async requestProviderPermission(
    providerId: ProviderId,
    customBaseUrl?: string,
  ): Promise<PermissionGrantResult> {
    if (providerId === 'mock') {
      return { granted: true, origins: [] };
    }
    const pattern = getProviderOriginPattern(providerId, customBaseUrl);
    if (!pattern) {
      return {
        granted: false,
        origins: [],
        error: `Provider "${providerId}" requires a configured base URL before requesting host permission.`,
      };
    }
    return this.requestOriginPermission(pattern);
  }

  async hasAllUrlsPermission(): Promise<boolean> {
    return this.hasOriginPermission(ALL_URLS_ORIGIN);
  }

  async requestAllUrlsPermission(): Promise<PermissionGrantResult> {
    return this.requestOriginPermission(ALL_URLS_ORIGIN);
  }

  async revokeAllUrlsPermission(): Promise<boolean> {
    return this.removeOriginPermission(ALL_URLS_ORIGIN);
  }

  async getGrantedOrigins(): Promise<string[]> {
    try {
      const all = await this.permissions.getAll();
      return [...(all.origins ?? [])];
    } catch {
      return [];
    }
  }

  onPermissionsRemoved(
    listener: (removed: RemovedPermissionsEvent) => void,
  ): () => void {
    const handler = (permissions: Browser.permissions.Permissions) => {
      const origins = [...(permissions.origins ?? [])];
      const named = [...(permissions.permissions ?? [])];
      if (origins.length === 0 && named.length === 0) {
        return;
      }
      listener({
        origins,
        permissions: named,
        includesAllUrls: origins.includes(ALL_URLS_ORIGIN),
      });
    };

    this.permissions.onRemoved.addListener(handler);
    return () => {
      this.permissions.onRemoved.removeListener(handler);
    };
  }

  async installOllamaOriginStripRule(
    baseUrl = 'http://localhost:11434/v1',
    options: { ruleId?: number; extensionOrigin?: string } = {},
  ): Promise<OllamaDnrResult> {
    const ruleId = options.ruleId ?? OLLAMA_ORIGIN_STRIP_RULE_ID;
    const extensionUrl = options.extensionOrigin ?? this.runtime.getURL('/');
    const rule = buildOllamaOriginStripRule(baseUrl, ruleId, extensionUrl);
    const urlFilter = rule.condition.urlFilter ?? '';
    const fallbackHint = getOllamaOriginsHint(options.extensionOrigin);

    if (
      !this.declarativeNetRequest ||
      typeof this.declarativeNetRequest.updateDynamicRules !== 'function'
    ) {
      return {
        applied: false,
        ruleId,
        urlFilter,
        fallbackHint,
        error: 'declarativeNetRequest.updateDynamicRules is unavailable.',
      };
    }

    try {
      await this.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: [ruleId],
        addRules: [rule],
      });
      return {
        applied: true,
        ruleId,
        urlFilter,
        fallbackHint,
      };
    } catch (err) {
      return {
        applied: false,
        ruleId,
        urlFilter,
        fallbackHint,
        error: getSanitizedErrorMessage(err),
      };
    }
  }

  async removeOllamaOriginStripRule(
    ruleId = OLLAMA_ORIGIN_STRIP_RULE_ID,
  ): Promise<boolean> {
    if (
      !this.declarativeNetRequest ||
      typeof this.declarativeNetRequest.updateDynamicRules !== 'function'
    ) {
      return false;
    }
    try {
      await this.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: [ruleId],
      });
      return true;
    } catch {
      return false;
    }
  }
}

export function matchesRemovedOrigin(
  targetOriginPattern: string,
  removedOrigins: readonly string[],
): boolean {
  return (
    removedOrigins.includes(ALL_URLS_ORIGIN) ||
    removedOrigins.includes(targetOriginPattern)
  );
}
