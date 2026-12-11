import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Browser } from 'wxt/browser';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { initializeBackground } from '../entrypoints/background';
import {
  DEFAULT_DNR_RULE_ID_END,
  DEFAULT_DNR_RULE_ID_START,
} from '../src/safety/dnr-policy';
import {
  VAULT_AUTOLOCK_ALARM,
  VAULT_SESSION_KEY,
  VaultStore,
} from '../src/vault/vault-store';

function makeFakeTab(
  overrides: Partial<Browser.tabs.Tab> = {},
): Browser.tabs.Tab {
  return {
    id: 1,
    index: 0,
    windowId: 10,
    highlighted: true,
    active: true,
    pinned: false,
    incognito: false,
    frozen: false,
    selected: true,
    discarded: false,
    autoDiscardable: true,
    groupId: -1,
    lastAccessed: Date.now(),
    ...overrides,
  };
}

describe('Background startup security integrations (WS-2 & WS-5)', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.restoreAllMocks();
  });

  it('wires registerAutoLockListener() at background startup so VAULT_AUTOLOCK_ALARM clears storage.session even when side panel is closed', async () => {
    // Initialize vault via a temporary side-panel VaultStore, then discard it
    // to simulate the side panel closing before the alarm fires.
    const panelVault = new VaultStore();
    await panelVault.initializeVault('bg-test-pass');
    await panelVault.setCredential({
      providerId: 'openai-responses',
      apiKey: 'sk-must-clear-on-alarm',
    });

    const beforeSession = await fakeBrowser.storage.session.get(null);
    expect(beforeSession[VAULT_SESSION_KEY]).toBeDefined();

    const bgHandle = initializeBackground();
    await bgHandle.dnrCleanupPromise;
    try {
      await fakeBrowser.alarms.onAlarm.trigger({
        name: VAULT_AUTOLOCK_ALARM,
        scheduledTime: Date.now(),
        persistAcrossSessions: false,
      });

      await vi.waitFor(async () => {
        const afterSession = await fakeBrowser.storage.session.get(null);
        expect(afterSession[VAULT_SESSION_KEY]).toBeUndefined();
      });

      const status = await new VaultStore().getStatus();
      expect(status.locked).toBe(true);
    } finally {
      bgHandle.dispose();
    }
  });

  it('calls cleanupStaleManagedDnrRules() at background startup to remove orphaned managed DNR rules while preserving unrelated rules', async () => {
    let sessionRules: Browser.declarativeNetRequest.Rule[] = [
      {
        id: 1,
        priority: 1,
        action: { type: 'allow' },
        condition: { urlFilter: 'http://localhost:11434/*' },
      },
      {
        id: DEFAULT_DNR_RULE_ID_START,
        priority: 1,
        action: { type: 'block' },
        condition: { urlFilter: '*', tabIds: [77] },
      },
      {
        id: DEFAULT_DNR_RULE_ID_END,
        priority: 30,
        action: { type: 'block' },
        condition: { requestDomains: ['evil.example'], tabIds: [77] },
      },
    ];

    const getSessionRules = vi.fn(async () => [...sessionRules]);
    const updateSessionRules = vi.fn(
      async (options: Browser.declarativeNetRequest.UpdateRuleOptions) => {
        if (options.removeRuleIds) {
          const removeSet = new Set(options.removeRuleIds);
          sessionRules = sessionRules.filter((r) => !removeSet.has(r.id));
        }
        if (options.addRules) {
          sessionRules.push(...options.addRules);
        }
      },
    );

    vi.spyOn(
      fakeBrowser.declarativeNetRequest,
      'getSessionRules',
    ).mockImplementation(getSessionRules);
    vi.spyOn(
      fakeBrowser.declarativeNetRequest,
      'updateSessionRules',
    ).mockImplementation(updateSessionRules);

    const bgHandle = initializeBackground();
    try {
      const removed = await bgHandle.dnrCleanupPromise;
      expect(removed).toEqual([
        DEFAULT_DNR_RULE_ID_START,
        DEFAULT_DNR_RULE_ID_END,
      ]);
      expect(sessionRules).toEqual([
        {
          id: 1,
          priority: 1,
          action: { type: 'allow' },
          condition: { urlFilter: 'http://localhost:11434/*' },
        },
      ]);
    } finally {
      bgHandle.dispose();
    }
  });

  it('calls sidePanel.setPanelBehavior({ openPanelOnActionClick: true }) at startup when sidePanel API is present', async () => {
    const setPanelBehavior = vi
      .spyOn(fakeBrowser.sidePanel, 'setPanelBehavior')
      .mockResolvedValue(undefined);

    const bgHandle = initializeBackground();
    await bgHandle.dnrCleanupPromise;
    try {
      expect(setPanelBehavior).toHaveBeenCalledTimes(1);
      expect(setPanelBehavior).toHaveBeenCalledWith({
        openPanelOnActionClick: true,
      });
    } finally {
      bgHandle.dispose();
    }
  });

  it('wires browser.action.onClicked to call sidebarAction.toggle() on Firefox and removes listener on dispose()', async () => {
    const toggle = vi.fn().mockResolvedValue(undefined);
    const open = vi.fn().mockResolvedValue(undefined);
    const browserWithSidebar = fakeBrowser as unknown as {
      sidebarAction?: {
        toggle?: () => Promise<void>;
        open?: () => Promise<void>;
      };
    };
    browserWithSidebar.sidebarAction = { toggle, open };

    const bgHandle = initializeBackground();
    await bgHandle.dnrCleanupPromise;
    try {
      expect(fakeBrowser.action.onClicked.hasListeners()).toBe(true);

      await fakeBrowser.action.onClicked.trigger(makeFakeTab());
      expect(toggle).toHaveBeenCalledTimes(1);
      expect(open).not.toHaveBeenCalled();

      // Fallback to sidebarAction.open() if toggle() rejects
      toggle.mockRejectedValueOnce(new Error('toggle unsupported'));
      await fakeBrowser.action.onClicked.trigger(makeFakeTab());
      await vi.waitFor(() => {
        expect(open).toHaveBeenCalledTimes(1);
      });
    } finally {
      bgHandle.dispose();
      delete browserWithSidebar.sidebarAction;
    }

    expect(fakeBrowser.action.onClicked.hasListeners()).toBe(false);
    await fakeBrowser.action.onClicked.trigger(makeFakeTab());
    expect(toggle).toHaveBeenCalledTimes(2);
  });

  it('falls back to sidePanel.open({ windowId }) on browser.action.onClicked when sidebarAction is absent', async () => {
    vi.spyOn(fakeBrowser.sidePanel, 'setPanelBehavior').mockResolvedValue(
      undefined,
    );
    const openPanel = vi
      .spyOn(fakeBrowser.sidePanel, 'open')
      .mockResolvedValue(undefined);

    const bgHandle = initializeBackground();
    await bgHandle.dnrCleanupPromise;
    try {
      await fakeBrowser.action.onClicked.trigger(
        makeFakeTab({ id: 2, windowId: 42 }),
      );
      expect(openPanel).toHaveBeenCalledTimes(1);
      expect(openPanel).toHaveBeenCalledWith({ windowId: 42 });
    } finally {
      bgHandle.dispose();
    }
  });
});
