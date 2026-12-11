import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Browser } from 'wxt/browser';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
  buildSessionDnrRules,
  cleanupStaleManagedDnrRules,
  DEFAULT_DNR_RULE_ID_START,
  DnrPolicyManager,
  withDnrSession,
} from '../src/safety/dnr-policy';

function createInMemoryDnr(
  initialRules: Browser.declarativeNetRequest.Rule[] = [],
) {
  let rules = [...initialRules];
  const updateSessionRules = vi.fn(
    async (options: Browser.declarativeNetRequest.UpdateRuleOptions) => {
      if (options.removeRuleIds && options.removeRuleIds.length > 0) {
        const removeSet = new Set(options.removeRuleIds);
        rules = rules.filter((r) => !removeSet.has(r.id));
      }
      if (options.addRules && options.addRules.length > 0) {
        rules.push(...options.addRules);
      }
    },
  );
  const getSessionRules = vi.fn(async () => [...rules]);
  return {
    dnr: { updateSessionRules, getSessionRules },
    getRules: () => [...rules],
  };
}

describe('WS-5 dnr-policy (INV-006)', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  it('builds allowlist + guardlist + blocklist DNR rules with explicit main_frame coverage and ASCII punycode domains', () => {
    const rules = buildSessionDnrRules(
      {
        allowlist: ['perplexity.ai.', 'münchen.de'],
        blocklist: ['evil.example.'],
      },
      { tabIds: [42] },
    );

    const catchAllBlock = rules.find((r) => r.condition.urlFilter === '*');
    expect(catchAllBlock).toBeDefined();
    expect(catchAllBlock?.priority).toBe(1);
    expect(catchAllBlock?.action.type).toBe('block');
    expect(catchAllBlock?.condition.resourceTypes).toContain('main_frame');
    expect(catchAllBlock?.condition.resourceTypes).toContain('sub_frame');
    expect(catchAllBlock?.condition.tabIds).toEqual([42]);

    const allowRule = rules.find((r) => r.action.type === 'allow');
    expect(allowRule?.priority).toBe(10);
    expect(allowRule?.condition.requestDomains).toEqual([
      'perplexity.ai',
      'xn--mnchen-3ya.de',
    ]);

    const blockRule = rules.find(
      (r) =>
        r.action.type === 'block' &&
        r.condition.requestDomains?.includes('evil.example'),
    );
    expect(blockRule?.priority).toBe(30);
  });

  it('never installs unscoped all-tabs catch-all rules when tabIds are omitted or empty', async () => {
    expect(buildSessionDnrRules({ allowlist: ['example.com'] })).toEqual([]);
    expect(
      buildSessionDnrRules({ allowlist: ['example.com'] }, { tabIds: [] }),
    ).toEqual([]);

    const { dnr, getRules } = createInMemoryDnr();
    const manager = new DnrPolicyManager(
      { allowlist: ['example.com'] },
      {
        dnr,
        webNavigationOnCommitted: fakeBrowser.webNavigation.onCommitted,
        tabs: { update: vi.fn(async () => ({})) },
      },
    );
    await expect(manager.activate()).rejects.toThrow(/explicit tabId/i);
    expect(getRules()).toEqual([]);
  });

  it('rolls back DNR rules if activate() fails after installing rules, and cleans up stale managed rules on startup', async () => {
    const unrelatedRule: Browser.declarativeNetRequest.Rule = {
      id: 1,
      priority: 1,
      action: { type: 'allow' },
      condition: { urlFilter: 'http://localhost:11434/*' },
    };
    const { dnr, getRules } = createInMemoryDnr([unrelatedRule]);

    const failingNav = {
      addListener: () => {
        throw new Error('listener unavailable');
      },
      removeListener: vi.fn(),
    };

    await expect(
      withDnrSession(
        { allowlist: ['example.com'] },
        {
          tabIds: [12],
          dnr,
          webNavigationOnCommitted: failingNav,
          tabs: { update: vi.fn(async () => ({})) },
        },
        async () => 'never reached',
      ),
    ).rejects.toThrow('listener unavailable');

    expect(getRules()).toEqual([unrelatedRule]);

    // Startup crash recovery helper removes stale managed rules only
    await dnr.updateSessionRules({
      addRules: [
        {
          id: DEFAULT_DNR_RULE_ID_START,
          priority: 1,
          action: { type: 'block' },
          condition: { urlFilter: '*' },
        },
        {
          id: DEFAULT_DNR_RULE_ID_START + 2,
          priority: 10,
          action: { type: 'allow' },
          condition: { requestDomains: ['example.com'] },
        },
      ],
    });
    const removed = await cleanupStaleManagedDnrRules({ dnr });
    expect(removed).toEqual([
      DEFAULT_DNR_RULE_ID_START,
      DEFAULT_DNR_RULE_ID_START + 2,
    ]);
    expect(getRules()).toEqual([unrelatedRule]);
  });

  it('manages session rule installation, policy updates, and clean teardown without touching unrelated rules', async () => {
    const unrelatedRule: Browser.declarativeNetRequest.Rule = {
      id: 1,
      priority: 1,
      action: { type: 'allow' },
      condition: { urlFilter: 'http://localhost:11434/*' },
    };
    const staleManagedRule: Browser.declarativeNetRequest.Rule = {
      id: DEFAULT_DNR_RULE_ID_START + 5,
      priority: 20,
      action: { type: 'block' },
      condition: { urlFilter: '*' },
    };
    const { dnr, getRules } = createInMemoryDnr([
      unrelatedRule,
      staleManagedRule,
    ]);
    const tabsUpdate = vi.fn(async () => ({}));

    const manager = new DnrPolicyManager(
      { allowlist: ['example.com'] },
      {
        tabIds: [7],
        dnr,
        webNavigationOnCommitted: fakeBrowser.webNavigation.onCommitted,
        tabs: { update: tabsUpdate },
      },
    );

    await manager.activate();
    expect(manager.isActive()).toBe(true);
    expect(getRules().some((r) => r.id === 1)).toBe(true);
    expect(getRules().some((r) => r.id === DEFAULT_DNR_RULE_ID_START + 5)).toBe(
      false,
    );
    expect(manager.getActiveRuleIds().length).toBeGreaterThan(0);

    await manager.updatePolicy({ blocklist: ['bad.example'] });
    const updatedBlock = getRules().find((r) =>
      r.condition.requestDomains?.includes('bad.example'),
    );
    expect(updatedBlock).toBeDefined();

    await manager.deactivate();
    expect(manager.isActive()).toBe(false);
    expect(manager.getActiveRuleIds()).toEqual([]);
    // Only the unrelated rule ID 1 remains
    expect(getRules()).toEqual([unrelatedRule]);

    // Idempotent second deactivate
    await manager.deactivate();
    expect(getRules()).toEqual([unrelatedRule]);
  });

  it('guarantees rule and listener cleanup via withDnrSession even when execution throws', async () => {
    const { dnr, getRules } = createInMemoryDnr();
    const tabsUpdate = vi.fn(async () => ({}));

    await expect(
      withDnrSession(
        { allowlist: ['example.com'] },
        {
          tabIds: [11],
          dnr,
          webNavigationOnCommitted: fakeBrowser.webNavigation.onCommitted,
          tabs: { update: tabsUpdate },
        },
        async (manager) => {
          expect(manager.isActive()).toBe(true);
          expect(getRules().length).toBeGreaterThan(0);
          throw new Error('simulated agent crash');
        },
      ),
    ).rejects.toThrow('simulated agent crash');

    expect(getRules()).toEqual([]);
    expect(fakeBrowser.webNavigation.onCommitted.hasListeners()).toBe(false);
  });

  it('enforces webNavigation.onCommitted guard on tracked tabs and redirects disallowed main-frame commits', async () => {
    const { dnr } = createInMemoryDnr();
    const tabsUpdate = vi.fn(async () => ({}));
    const blockedEvents: string[] = [];

    const manager = new DnrPolicyManager(
      { allowlist: ['example.com'] },
      {
        tabIds: [10],
        dnr,
        webNavigationOnCommitted: fakeBrowser.webNavigation.onCommitted,
        tabs: { update: tabsUpdate },
        onBlockedNavigation: (ev) => {
          blockedEvents.push(`${ev.tabId}:${ev.url}:${ev.decision.reason}`);
        },
      },
    );

    await manager.activate();

    const baseDetails = {
      documentId: 'doc-1',
      documentLifecycle: 'active' as const,
      frameId: 0,
      frameType: 'outermost_frame' as const,
      parentFrameId: -1,
      processId: 1,
      timeStamp: Date.now(),
      transitionQualifiers: [],
      transitionType: 'link' as const,
    };

    // Allowed URL on tracked tab -> no redirect
    await fakeBrowser.webNavigation.onCommitted.trigger({
      ...baseDetails,
      tabId: 10,
      url: 'https://example.com./dashboard',
    });
    expect(tabsUpdate).not.toHaveBeenCalled();

    // Disallowed URL on UNTRACKED tab -> ignored
    await fakeBrowser.webNavigation.onCommitted.trigger({
      ...baseDetails,
      tabId: 99,
      url: 'https://chase.com/',
    });
    expect(tabsUpdate).not.toHaveBeenCalled();

    // Disallowed URL on tracked tab -> recorded + redirected to about:blank
    await fakeBrowser.webNavigation.onCommitted.trigger({
      ...baseDetails,
      tabId: 10,
      url: 'https://chase.com/login',
    });
    expect(blockedEvents).toEqual([
      '10:https://chase.com/login:GUARDLIST_BLOCKED',
    ]);
    expect(tabsUpdate).toHaveBeenCalledWith(10, { url: 'about:blank' });

    // about:blank redirect target itself must not trigger infinite redirect
    tabsUpdate.mockClear();
    await fakeBrowser.webNavigation.onCommitted.trigger({
      ...baseDetails,
      tabId: 10,
      url: 'about:blank',
    });
    expect(tabsUpdate).not.toHaveBeenCalled();

    // Clearing tracked tabs deactivates cleanly and never redirects unrelated tabs
    await manager.setTrackedTabIds([]);
    expect(manager.isActive()).toBe(false);
    expect(manager.getActiveRuleIds()).toEqual([]);
    expect(fakeBrowser.webNavigation.onCommitted.hasListeners()).toBe(false);

    tabsUpdate.mockClear();
    await fakeBrowser.webNavigation.onCommitted.trigger({
      ...baseDetails,
      tabId: 99,
      url: 'https://chase.com/login',
    });
    expect(tabsUpdate).not.toHaveBeenCalled();

    // Same atomic deactivation when updatePolicy(..., []) clears tabIds while active
    await manager.setTrackedTabIds([10]);
    await manager.activate();
    expect(manager.isActive()).toBe(true);
    await manager.updatePolicy({ allowlist: ['example.com'] }, []);
    expect(manager.isActive()).toBe(false);
    expect(manager.getActiveRuleIds()).toEqual([]);
    expect(fakeBrowser.webNavigation.onCommitted.hasListeners()).toBe(false);
  });

  it('serializes concurrent activate/setTrackedTabIds/deactivate calls without deadlocks or post-deactivate rule leaks', async () => {
    let releaseFirstUpdate: (() => void) | undefined;
    let notifyEntered!: () => void;
    const firstUpdateEntered = new Promise<void>((resolve) => {
      notifyEntered = resolve;
    });
    let blockNextUpdate = false;
    let rules: Browser.declarativeNetRequest.Rule[] = [];

    const dnr = {
      getSessionRules: vi.fn(async () => [...rules]),
      updateSessionRules: vi.fn(
        async (options: Browser.declarativeNetRequest.UpdateRuleOptions) => {
          if (blockNextUpdate) {
            blockNextUpdate = false;
            notifyEntered();
            await new Promise<void>((resolve) => {
              releaseFirstUpdate = resolve;
            });
          }
          if (options.removeRuleIds?.length) {
            const drop = new Set(options.removeRuleIds);
            rules = rules.filter((r) => !drop.has(r.id));
          }
          if (options.addRules?.length) {
            rules.push(...options.addRules);
          }
        },
      ),
    };

    const manager = new DnrPolicyManager(
      { allowlist: ['example.com'] },
      {
        tabIds: [10],
        dnr,
        webNavigationOnCommitted: fakeBrowser.webNavigation.onCommitted,
        tabs: { update: vi.fn(async () => ({})) },
      },
    );

    blockNextUpdate = true;
    const activatePromise = manager.activate();
    const updatePromise = manager.setTrackedTabIds([10, 11]);
    const deactivatePromise = manager.deactivate();

    await firstUpdateEntered;
    releaseFirstUpdate?.();

    await Promise.all([activatePromise, updatePromise, deactivatePromise]);

    expect(manager.isActive()).toBe(false);
    expect(manager.getActiveRuleIds()).toEqual([]);
    expect(rules).toEqual([]);
    expect(fakeBrowser.webNavigation.onCommitted.hasListeners()).toBe(false);
  });

  it('emits non-overridable DNR block rules for all cloud metadata hosts including 169.254.170.2, metadata.goog, and [fd00:ec2::254]', () => {
    const rules = buildSessionDnrRules(
      {
        includeDefaultGuardlist: false,
        guardlistOverrides: [
          '169.254.169.254',
          '169.254.170.2',
          'metadata.google.internal',
          'metadata.goog',
        ],
        allowlist: ['example.com', '169.254.170.2', 'metadata.goog'],
      },
      { tabIds: [5] },
    );

    const metadataDomainBlock = rules.find(
      (r) =>
        r.action.type === 'block' &&
        (r.priority ?? 0) > 25 &&
        r.condition.requestDomains?.includes('169.254.170.2'),
    );
    expect(metadataDomainBlock).toBeDefined();
    expect(metadataDomainBlock?.condition.requestDomains).toEqual(
      expect.arrayContaining([
        '169.254.169.254',
        '169.254.170.2',
        'metadata.google.internal',
        'metadata.goog',
      ]),
    );

    const ipv6MetadataFilters = rules
      .filter((r) => r.action.type === 'block' && (r.priority ?? 0) > 25)
      .map((r) => r.condition.urlFilter)
      .filter((f): f is string => typeof f === 'string');

    expect(ipv6MetadataFilters).toContain('*://[fd00:ec2::254]/*');
  });
});
