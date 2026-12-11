import { type Browser, browser } from 'wxt/browser';
import {
  getProviderOriginPattern,
  type ProviderId,
  toOriginMatchPattern,
} from '../providers/registry';
import { safeListen } from '../shared/browser-events';
import { getErrorMessage } from '../shared/errors';
import {
  buildOllamaOriginStripRule,
  type DeclarativeNetRequestLike,
  getOllamaOriginsHint,
  installOllamaOriginStripRule,
  OLLAMA_ORIGIN_STRIP_RULE_ID,
  OLLAMA_SERVE_COMMAND,
  type OllamaDnrResult,
  type RuntimeLike,
  removeOllamaOriginStripRule,
} from './ollama-dnr';

export {
  buildOllamaOriginStripRule,
  type DeclarativeNetRequestLike,
  getOllamaOriginsHint,
  OLLAMA_ORIGIN_STRIP_RULE_ID,
  OLLAMA_SERVE_COMMAND,
  type OllamaDnrResult,
  type RuntimeLike,
};

export const ALL_URLS_ORIGIN = '<all_urls>';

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

export interface PermissionsLike {
  contains(permissions: Browser.permissions.Permissions): Promise<boolean>;
  request(permissions: Browser.permissions.Permissions): Promise<boolean>;
  remove(permissions: Browser.permissions.Permissions): Promise<boolean>;
  onRemoved: {
    addListener(
      callback: (permissions: Browser.permissions.Permissions) => void,
    ): void;
    removeListener(
      callback: (permissions: Browser.permissions.Permissions) => void,
    ): void;
  };
}

export interface HostPermissionDependencies {
  permissions?: PermissionsLike;
  declarativeNetRequest?: DeclarativeNetRequestLike;
  runtime?: RuntimeLike;
}

function isAllowedOriginMatchPattern(pattern: string): boolean {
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
      return { granted, origins: [originPattern] };
    } catch (err) {
      return {
        granted: false,
        origins: [originPattern],
        error:
          getErrorMessage(err, 200, 'Operation failed') || 'Operation failed',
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
    return this.hasOriginPermission(toOriginMatchPattern(url));
  }

  async requestUrlPermission(url: string): Promise<PermissionGrantResult> {
    return this.requestOriginPermission(toOriginMatchPattern(url));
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

  onPermissionsRemoved(
    listener: (removed: RemovedPermissionsEvent) => void,
  ): () => void {
    return safeListen(this.permissions.onRemoved, (permissions) => {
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
    });
  }

  async installOllamaOriginStripRule(
    baseUrl = 'http://localhost:11434/v1',
    options: { ruleId?: number; extensionOrigin?: string } = {},
  ): Promise<OllamaDnrResult> {
    return installOllamaOriginStripRule(
      {
        declarativeNetRequest: this.declarativeNetRequest,
        runtime: this.runtime,
      },
      baseUrl,
      options,
    );
  }

  async removeOllamaOriginStripRule(
    ruleId = OLLAMA_ORIGIN_STRIP_RULE_ID,
  ): Promise<boolean> {
    return removeOllamaOriginStripRule(this.declarativeNetRequest, ruleId);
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
