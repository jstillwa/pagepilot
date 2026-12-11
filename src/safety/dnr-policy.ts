import { type Browser, browser as wxtBrowser } from 'wxt/browser';
import {
  type DomainPolicyConfig,
  type DomainPolicyDecision,
  evaluateDomainPolicy,
  getEffectiveGuardlist,
  normalizeDomainList,
} from './domain-policy';

export const DEFAULT_DNR_RULE_ID_START = 10_000;
export const DEFAULT_DNR_RULE_ID_END = 10_999;

const ENFORCED_RESOURCE_TYPES: readonly `${Browser.declarativeNetRequest.ResourceType}`[] =
  [
    'main_frame',
    'sub_frame',
    'stylesheet',
    'script',
    'image',
    'font',
    'object',
    'xmlhttprequest',
    'ping',
    'csp_report',
    'media',
    'websocket',
    'other',
  ];

export interface BlockedNavigationEvent {
  readonly tabId: number;
  readonly frameId: number;
  readonly url: string;
  readonly decision: DomainPolicyDecision;
}

export interface DnrApiAdapter {
  updateSessionRules(
    options: Browser.declarativeNetRequest.UpdateRuleOptions,
  ): Promise<void>;
  getSessionRules(): Promise<Browser.declarativeNetRequest.Rule[]>;
}

export interface WebNavigationCommittedEvent {
  addListener(
    callback: (
      details: Browser.webNavigation.WebNavigationTransitionCallbackDetails,
    ) => void,
  ): void;
  removeListener(
    callback: (
      details: Browser.webNavigation.WebNavigationTransitionCallbackDetails,
    ) => void,
  ): void;
}

export interface TabsRedirectAdapter {
  update(
    tabId: number,
    updateProperties: { url?: string },
  ): Promise<unknown> | undefined;
}

export interface DnrPolicyOptions {
  readonly tabIds?: readonly number[];
  readonly ruleIdStart?: number;
  readonly ruleIdEnd?: number;
  readonly redirectBlockedMainFrame?: boolean;
  readonly onBlockedNavigation?: (event: BlockedNavigationEvent) => void;
  readonly dnr?: DnrApiAdapter;
  readonly webNavigationOnCommitted?: WebNavigationCommittedEvent;
  readonly tabs?: TabsRedirectAdapter;
}

function splitDnrDomains(domains: readonly string[]): {
  requestDomains: string[];
  ipv6Filters: string[];
} {
  const requestDomains: string[] = [];
  const ipv6Filters: string[] = [];
  for (const domain of domains) {
    if (domain.startsWith('[') && domain.endsWith(']')) {
      ipv6Filters.push(`*://${domain}/*`);
    } else {
      requestDomains.push(domain);
    }
  }
  return { requestDomains, ipv6Filters };
}

export function buildSessionDnrRules(
  policy: DomainPolicyConfig,
  options: {
    tabIds?: readonly number[];
    ruleIdStart?: number;
    ruleIdEnd?: number;
  } = {},
): Browser.declarativeNetRequest.Rule[] {
  if (!options.tabIds || options.tabIds.length === 0) {
    return [];
  }

  const ruleIdStart = options.ruleIdStart ?? DEFAULT_DNR_RULE_ID_START;
  const ruleIdEnd = options.ruleIdEnd ?? DEFAULT_DNR_RULE_ID_END;
  let nextId = ruleIdStart;

  const allocId = (): number => {
    if (nextId > ruleIdEnd) {
      throw new Error(
        `DNR session rule count exceeded allocated range [${ruleIdStart}, ${ruleIdEnd}]`,
      );
    }
    return nextId++;
  };

  const tabScope: Pick<Browser.declarativeNetRequest.RuleCondition, 'tabIds'> =
    {
      tabIds: [...options.tabIds],
    };

  const resourceTypes = [...ENFORCED_RESOURCE_TYPES];
  const rules: Browser.declarativeNetRequest.Rule[] = [];

  const allowlist = normalizeDomainList(policy.allowlist);
  const blocklist = normalizeDomainList(policy.blocklist);
  const guardlist = getEffectiveGuardlist(policy);
  const guardlistOverrides = normalizeDomainList(policy.guardlistOverrides);

  // Priority 1: When allowlist is active, block all other requests in scope
  if (allowlist.length > 0) {
    rules.push({
      id: allocId(),
      priority: 1,
      action: { type: 'block' },
      condition: {
        urlFilter: '*',
        resourceTypes,
        ...tabScope,
      },
    });

    // Priority 10: Permit explicitly allowlisted domains
    const { requestDomains, ipv6Filters } = splitDnrDomains(allowlist);
    if (requestDomains.length > 0) {
      rules.push({
        id: allocId(),
        priority: 10,
        action: { type: 'allow' },
        condition: {
          requestDomains,
          resourceTypes,
          ...tabScope,
        },
      });
    }
    for (const urlFilter of ipv6Filters) {
      rules.push({
        id: allocId(),
        priority: 10,
        action: { type: 'allow' },
        condition: {
          urlFilter,
          resourceTypes,
          ...tabScope,
        },
      });
    }
  }

  // Priority 20: Default sensitive banking / password-manager / IdP guardlist
  if (guardlist.length > 0) {
    const { requestDomains, ipv6Filters } = splitDnrDomains(guardlist);
    if (requestDomains.length > 0) {
      rules.push({
        id: allocId(),
        priority: 20,
        action: { type: 'block' },
        condition: {
          requestDomains,
          resourceTypes,
          ...tabScope,
        },
      });
    }
    for (const urlFilter of ipv6Filters) {
      rules.push({
        id: allocId(),
        priority: 20,
        action: { type: 'block' },
        condition: {
          urlFilter,
          resourceTypes,
          ...tabScope,
        },
      });
    }
  }

  // Priority 25: Explicit guardlist overrides (only when not ruled out by allowlist)
  const effectiveOverrides =
    allowlist.length > 0
      ? guardlistOverrides.filter((override) =>
          allowlist.some(
            (allowed) =>
              override === allowed || override.endsWith(`.${allowed}`),
          ),
        )
      : guardlistOverrides;

  if (effectiveOverrides.length > 0) {
    const { requestDomains, ipv6Filters } = splitDnrDomains(effectiveOverrides);
    if (requestDomains.length > 0) {
      rules.push({
        id: allocId(),
        priority: 25,
        action: { type: 'allow' },
        condition: {
          requestDomains,
          resourceTypes,
          ...tabScope,
        },
      });
    }
    for (const urlFilter of ipv6Filters) {
      rules.push({
        id: allocId(),
        priority: 25,
        action: { type: 'allow' },
        condition: {
          urlFilter,
          resourceTypes,
          ...tabScope,
        },
      });
    }
  }

  // Priority 30: Explicit blocklist always wins
  if (blocklist.length > 0) {
    const { requestDomains, ipv6Filters } = splitDnrDomains(blocklist);
    if (requestDomains.length > 0) {
      rules.push({
        id: allocId(),
        priority: 30,
        action: { type: 'block' },
        condition: {
          requestDomains,
          resourceTypes,
          ...tabScope,
        },
      });
    }
    for (const urlFilter of ipv6Filters) {
      rules.push({
        id: allocId(),
        priority: 30,
        action: { type: 'block' },
        condition: {
          urlFilter,
          resourceTypes,
          ...tabScope,
        },
      });
    }
  }

  return rules;
}

export class DnrPolicyManager {
  private policy: DomainPolicyConfig;
  private tabIds: number[];
  private readonly ruleIdStart: number;
  private readonly ruleIdEnd: number;
  private readonly redirectBlockedMainFrame: boolean;
  private readonly onBlockedNavigation?: (
    event: BlockedNavigationEvent,
  ) => void;
  private readonly dnr: DnrApiAdapter;
  private readonly webNavigationOnCommitted: WebNavigationCommittedEvent;
  private readonly tabs: TabsRedirectAdapter;
  private active = false;
  private listenerAttached = false;
  private activeRuleIds = new Set<number>();

  constructor(policy: DomainPolicyConfig = {}, options: DnrPolicyOptions = {}) {
    this.policy = policy;
    this.tabIds = options.tabIds ? [...options.tabIds] : [];
    this.ruleIdStart = options.ruleIdStart ?? DEFAULT_DNR_RULE_ID_START;
    this.ruleIdEnd = options.ruleIdEnd ?? DEFAULT_DNR_RULE_ID_END;
    this.redirectBlockedMainFrame = options.redirectBlockedMainFrame ?? true;
    this.onBlockedNavigation = options.onBlockedNavigation;
    this.dnr = options.dnr ?? wxtBrowser.declarativeNetRequest;
    this.webNavigationOnCommitted =
      options.webNavigationOnCommitted ?? wxtBrowser.webNavigation.onCommitted;
    this.tabs = options.tabs ?? wxtBrowser.tabs;
  }

  isActive(): boolean {
    return this.active;
  }

  getActiveRuleIds(): number[] {
    return [...this.activeRuleIds];
  }

  private readonly handleCommitted = (
    details: Browser.webNavigation.WebNavigationTransitionCallbackDetails,
  ): void => {
    if (!this.active) {
      return;
    }
    if (this.tabIds.length === 0 || !this.tabIds.includes(details.tabId)) {
      return;
    }
    // Avoid infinite redirect loop on our own blanking fallback page
    if (details.url === 'about:blank') {
      return;
    }

    const decision = evaluateDomainPolicy(details.url, this.policy);
    if (decision.allowed) {
      return;
    }

    this.onBlockedNavigation?.({
      tabId: details.tabId,
      frameId: details.frameId,
      url: details.url,
      decision,
    });

    if (
      this.redirectBlockedMainFrame &&
      details.frameId === 0 &&
      details.tabId >= 0
    ) {
      try {
        const result = this.tabs.update(details.tabId, { url: 'about:blank' });
        if (
          result &&
          typeof (result as Promise<unknown>).catch === 'function'
        ) {
          (result as Promise<unknown>).catch(() => {
            // Tab may already be closed during teardown
          });
        }
      } catch {
        // Ignore synchronous tab-update errors on closed tabs
      }
    }
  };

  private async collectManagedRuleIds(): Promise<number[]> {
    const ids = new Set<number>(this.activeRuleIds);
    try {
      const existing = await this.dnr.getSessionRules();
      for (const rule of existing) {
        if (rule.id >= this.ruleIdStart && rule.id <= this.ruleIdEnd) {
          ids.add(rule.id);
        }
      }
    } catch {
      // Fall back to tracked IDs if getSessionRules is unavailable
    }
    return [...ids];
  }

  async activate(): Promise<void> {
    if (this.tabIds.length === 0) {
      throw new Error(
        'DnrPolicyManager.activate() requires at least one explicit tabId',
      );
    }
    await this.applyRules();
    try {
      if (!this.listenerAttached) {
        this.webNavigationOnCommitted.addListener(this.handleCommitted);
        this.listenerAttached = true;
      }
      this.active = true;
    } catch (error) {
      await this.deactivate().catch(() => {});
      throw error;
    }
  }

  async updatePolicy(
    policy: DomainPolicyConfig,
    tabIds?: readonly number[],
  ): Promise<void> {
    this.policy = policy;
    if (tabIds !== undefined) {
      this.tabIds = [...tabIds];
    }
    if (this.active) {
      if (this.tabIds.length === 0) {
        await this.deactivate();
        return;
      }
      await this.applyRules();
    }
  }

  async setTrackedTabIds(tabIds: readonly number[]): Promise<void> {
    this.tabIds = [...tabIds];
    if (this.active) {
      if (this.tabIds.length === 0) {
        await this.deactivate();
        return;
      }
      await this.applyRules();
    }
  }

  private async applyRules(): Promise<void> {
    const removeRuleIds = await this.collectManagedRuleIds();
    const addRules = buildSessionDnrRules(this.policy, {
      tabIds: this.tabIds,
      ruleIdStart: this.ruleIdStart,
      ruleIdEnd: this.ruleIdEnd,
    });

    if (removeRuleIds.length === 0 && addRules.length === 0) {
      this.activeRuleIds.clear();
      return;
    }

    try {
      await this.dnr.updateSessionRules({ removeRuleIds, addRules });
      this.activeRuleIds = new Set(addRules.map((r) => r.id));
    } catch (error) {
      await this.deactivate().catch(() => {});
      throw error;
    }
  }

  async deactivate(): Promise<void> {
    this.active = false;
    if (this.listenerAttached) {
      try {
        this.webNavigationOnCommitted.removeListener(this.handleCommitted);
      } finally {
        this.listenerAttached = false;
      }
    }

    const removeRuleIds = await this.collectManagedRuleIds();
    this.activeRuleIds.clear();
    if (removeRuleIds.length > 0) {
      await this.dnr.updateSessionRules({ removeRuleIds });
    }
  }
}

export async function cleanupStaleManagedDnrRules(
  options: {
    readonly ruleIdStart?: number;
    readonly ruleIdEnd?: number;
    readonly dnr?: DnrApiAdapter;
  } = {},
): Promise<number[]> {
  const ruleIdStart = options.ruleIdStart ?? DEFAULT_DNR_RULE_ID_START;
  const ruleIdEnd = options.ruleIdEnd ?? DEFAULT_DNR_RULE_ID_END;
  const dnr = options.dnr ?? wxtBrowser.declarativeNetRequest;
  const existing = await dnr.getSessionRules();
  const removeRuleIds = existing
    .filter((rule) => rule.id >= ruleIdStart && rule.id <= ruleIdEnd)
    .map((rule) => rule.id);

  if (removeRuleIds.length > 0) {
    await dnr.updateSessionRules({ removeRuleIds });
  }
  return removeRuleIds;
}

export async function withDnrSession<T>(
  policy: DomainPolicyConfig,
  options: DnrPolicyOptions,
  fn: (manager: DnrPolicyManager) => Promise<T>,
): Promise<T> {
  const manager = new DnrPolicyManager(policy, options);
  await manager.activate();
  try {
    return await fn(manager);
  } finally {
    await manager.deactivate();
  }
}
