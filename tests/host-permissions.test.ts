import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
  ALL_URLS_ORIGIN,
  buildOllamaOriginStripRule,
  type DeclarativeNetRequestLike,
  getOllamaOriginsHint,
  HostPermissionManager,
  matchesRemovedOrigin,
  OLLAMA_ORIGIN_STRIP_RULE_ID,
  type PermissionsLike,
} from '../src/permissions/host-permissions';

describe('WS-2 HostPermissionManager and Ollama DNR helper', () => {
  type RemovedCallback = (permissions: {
    origins?: string[];
    permissions?: string[];
  }) => void;
  let removedListeners: Set<RemovedCallback>;
  let permissionsMock: {
    contains: ReturnType<typeof vi.fn<PermissionsLike['contains']>>;
    request: ReturnType<typeof vi.fn<PermissionsLike['request']>>;
    remove: ReturnType<typeof vi.fn<PermissionsLike['remove']>>;
    getAll: ReturnType<typeof vi.fn<PermissionsLike['getAll']>>;
    onRemoved: PermissionsLike['onRemoved'] & {
      trigger: (permissions: {
        origins?: string[];
        permissions?: string[];
      }) => void;
    };
  };
  let dnrMock: {
    updateDynamicRules: ReturnType<
      typeof vi.fn<DeclarativeNetRequestLike['updateDynamicRules']>
    >;
    getDynamicRules: ReturnType<
      typeof vi.fn<NonNullable<DeclarativeNetRequestLike['getDynamicRules']>>
    >;
  };

  beforeEach(() => {
    fakeBrowser.reset();
    removedListeners = new Set();
    permissionsMock = {
      contains: vi.fn<PermissionsLike['contains']>().mockResolvedValue(false),
      request: vi.fn<PermissionsLike['request']>().mockResolvedValue(true),
      remove: vi.fn<PermissionsLike['remove']>().mockResolvedValue(true),
      getAll: vi
        .fn<PermissionsLike['getAll']>()
        .mockResolvedValue({ origins: [], permissions: [] }),
      onRemoved: {
        addListener: (cb) => {
          removedListeners.add(cb as RemovedCallback);
        },
        removeListener: (cb) => {
          removedListeners.delete(cb as RemovedCallback);
        },
        trigger: (perms) => {
          for (const cb of removedListeners) {
            cb(perms);
          }
        },
      },
    };
    dnrMock = {
      updateDynamicRules: vi
        .fn<DeclarativeNetRequestLike['updateDynamicRules']>()
        .mockResolvedValue(undefined),
      getDynamicRules: vi
        .fn<NonNullable<DeclarativeNetRequestLike['getDynamicRules']>>()
        .mockResolvedValue([]),
    };
  });

  it('requests per-provider origin permissions and skips mock provider', async () => {
    const manager = new HostPermissionManager({
      permissions: permissionsMock,
      declarativeNetRequest: dnrMock,
    });

    const mockResult = await manager.requestProviderPermission('mock');
    expect(mockResult).toEqual({ granted: true, origins: [] });
    expect(permissionsMock.request).not.toHaveBeenCalled();

    const openaiResult =
      await manager.requestProviderPermission('openai-responses');
    expect(openaiResult).toEqual({
      granted: true,
      origins: ['https://api.openai.com/*'],
    });
    expect(permissionsMock.request).toHaveBeenCalledWith({
      origins: ['https://api.openai.com/*'],
    });

    const azureMissing =
      await manager.requestProviderPermission('azure-foundry');
    expect(azureMissing.granted).toBe(false);
    expect(azureMissing.error).toContain('requires a configured base URL');

    const azureWithUrl = await manager.requestProviderPermission(
      'azure-foundry',
      'https://demo.services.ai.azure.com/openai/v1',
    );
    expect(azureWithUrl).toEqual({
      granted: true,
      origins: ['https://demo.services.ai.azure.com/*'],
    });
  });

  it('handles permission denial and runtime errors without throwing', async () => {
    permissionsMock.request.mockResolvedValueOnce(false);
    const manager = new HostPermissionManager({
      permissions: permissionsMock,
      declarativeNetRequest: dnrMock,
    });

    const denied = await manager.requestProviderPermission('anthropic');
    expect(denied).toEqual({
      granted: false,
      origins: ['https://api.anthropic.com/*'],
    });

    permissionsMock.request.mockRejectedValueOnce(
      new Error('Must be called during a user gesture'),
    );
    const errored = await manager.requestAllUrlsPermission();
    expect(errored.granted).toBe(false);
    expect(errored.origins).toEqual([ALL_URLS_ORIGIN]);
    expect(errored.error).toContain('user gesture');
  });

  it('rejects privileged or unsafe URL schemes before calling permissions.request', async () => {
    const manager = new HostPermissionManager({
      permissions: permissionsMock,
      declarativeNetRequest: dnrMock,
    });

    await expect(
      manager.requestUrlPermission('chrome://settings'),
    ).rejects.toThrow();
    await expect(
      manager.requestUrlPermission('file:///etc/passwd'),
    ).rejects.toThrow();
    await expect(
      manager.requestUrlPermission('javascript:alert(1)'),
    ).rejects.toThrow();

    const badPattern = await manager.requestOriginPermission('file:///*');
    expect(badPattern.granted).toBe(false);
    expect(badPattern.error).toContain('Invalid or disallowed');
    expect(permissionsMock.request).not.toHaveBeenCalled();
  });

  it('handles permissions.onRemoved for Firefox runtime permission revocation', async () => {
    const manager = new HostPermissionManager({
      permissions: permissionsMock,
      declarativeNetRequest: dnrMock,
    });

    const received: Array<{
      origins: string[];
      includesAllUrls: boolean;
    }> = [];
    const unsubscribe = manager.onPermissionsRemoved((event) => {
      received.push({
        origins: event.origins,
        includesAllUrls: event.includesAllUrls,
      });
    });

    permissionsMock.onRemoved.trigger({
      origins: ['https://api.openai.com/*', ALL_URLS_ORIGIN],
    });

    expect(received).toHaveLength(1);
    const first = received[0];
    expect(first).toEqual({
      origins: ['https://api.openai.com/*', ALL_URLS_ORIGIN],
      includesAllUrls: true,
    });
    expect(
      matchesRemovedOrigin('https://example.com/*', first?.origins ?? []),
    ).toBe(true);

    unsubscribe();
    permissionsMock.onRemoved.trigger({
      origins: ['https://api.anthropic.com/*'],
    });
    expect(received).toHaveLength(1);
  });

  it('installs Ollama Origin-stripping DNR rule preserving Host and returns OLLAMA_ORIGINS hint', async () => {
    const manager = new HostPermissionManager({
      permissions: permissionsMock,
      declarativeNetRequest: dnrMock,
    });

    const rule = buildOllamaOriginStripRule('http://localhost:11434/v1');
    expect(rule).toEqual({
      id: OLLAMA_ORIGIN_STRIP_RULE_ID,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [{ header: 'Origin', operation: 'remove' }],
      },
      condition: {
        urlFilter: '|http://localhost:11434/*',
        initiatorDomains: ['test-extension-id'],
        resourceTypes: ['xmlhttprequest'],
      },
    });
    // Ensure Host header is never modified or removed
    expect(
      rule.action.requestHeaders?.some(
        (h) => h.header.toLowerCase() === 'host',
      ),
    ).toBe(false);

    const res = await manager.installOllamaOriginStripRule(
      'http://127.0.0.1:11434/v1',
      { extensionOrigin: 'moz-extension://1234-abcd' },
    );
    expect(res.applied).toBe(true);
    expect(res.urlFilter).toBe('|http://127.0.0.1:11434/*');
    expect(res.fallbackHint).toContain('OLLAMA_ORIGINS=');
    expect(res.fallbackHint).toContain('moz-extension://1234-abcd');
    expect(dnrMock.updateDynamicRules).toHaveBeenCalledWith({
      removeRuleIds: [OLLAMA_ORIGIN_STRIP_RULE_ID],
      addRules: [
        expect.objectContaining({
          id: OLLAMA_ORIGIN_STRIP_RULE_ID,
          condition: {
            urlFilter: '|http://127.0.0.1:11434/*',
            initiatorDomains: ['1234-abcd'],
            resourceTypes: ['xmlhttprequest'],
          },
        }),
      ],
    });

    await expect(manager.removeOllamaOriginStripRule()).resolves.toBe(true);
    expect(dnrMock.updateDynamicRules).toHaveBeenLastCalledWith({
      removeRuleIds: [OLLAMA_ORIGIN_STRIP_RULE_ID],
    });
  });

  it('refuses non-loopback hosts for Origin stripping and gracefully falls back on DNR error', async () => {
    expect(() =>
      buildOllamaOriginStripRule('https://api.openai.com/v1'),
    ).toThrow(/non-loopback/);
    expect(() =>
      buildOllamaOriginStripRule(
        'http://localhost:11434/v1',
        OLLAMA_ORIGIN_STRIP_RULE_ID,
        'https://evil.example.com',
      ),
    ).toThrow(/Unsupported extension initiator protocol/);

    dnrMock.updateDynamicRules.mockRejectedValueOnce(
      new Error('DNR modifyHeaders unsupported'),
    );
    const manager = new HostPermissionManager({
      permissions: permissionsMock,
      declarativeNetRequest: dnrMock,
    });

    const fallback = await manager.installOllamaOriginStripRule();
    expect(fallback.applied).toBe(false);
    expect(fallback.error).toContain('DNR modifyHeaders unsupported');
    expect(fallback.fallbackHint).toBe(getOllamaOriginsHint());
  });
});
