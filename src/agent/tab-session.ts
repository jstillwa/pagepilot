import type { Browser } from 'wxt/browser';
import type { ParsedToolCall } from '../driver/tool-contract';
import type { DriverTabInfo, ManageTabsResult } from '../driver/types';
import {
  type ActionClassification,
  classifyAction,
} from '../safety/action-classifier';
import { type DnrApiAdapter, DnrPolicyManager } from '../safety/dnr-policy';
import {
  type DomainPolicyConfig,
  evaluateDomainPolicy,
} from '../safety/domain-policy';
import { redactReceipt, redactText, redactUrl } from '../safety/redactor';
import type { OutcomeBuilders } from './snapshot-bridge';
import {
  type ActiveRunState,
  AgentDomainBlockedError,
  type ContainerTabOptions,
  type ContainerTabResult,
  type ContextualIdentitiesApiLike,
  type OrchestratorEvent,
  type TabsApiLike,
  type ToolExecutionOutcome,
} from './types';

function isHttpUrl(url: string | undefined): url is string {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

export function recordKnownHttpUrl(
  run: ActiveRunState,
  url: string | undefined,
): void {
  if (isHttpUrl(url)) run.lastKnownUrl = url;
}

export async function syncDnrTrackedTabs(run: ActiveRunState): Promise<void> {
  const dnr = run.dnrManager;
  if (!dnr) return;
  const tabIds = [...run.attachedTabs];
  await dnr.setTrackedTabIds(tabIds);
  if (tabIds.length > 0 && !dnr.isActive()) await dnr.activate();
}

export async function resolveActiveTabUrl(
  run: ActiveRunState,
  tabs: TabsApiLike,
  activeTabId: number,
): Promise<string> {
  if (run.attachedTabs.has(activeTabId)) {
    try {
      const tab = await tabs.get(activeTabId);
      if (tab.incognito === true) run.hasIncognitoTab = true;
      if (tab.url) {
        recordKnownHttpUrl(run, tab.url);
        return tab.url;
      }
    } catch {
      // Fall through to cached snapshot URL if tab lookup fails.
    }
  }
  const cachedUrl = run.lastSnapshots.get(activeTabId)?.url ?? '';
  recordKnownHttpUrl(run, cachedUrl);
  return cachedUrl;
}

export function assertAllowedTabUrl(
  url: string | undefined,
  policy: DomainPolicyConfig,
): void {
  if (!url || url === 'about:blank') return;
  const decision = evaluateDomainPolicy(url, policy);
  if (!decision.allowed) throw new AgentDomainBlockedError(decision);
}

export async function attachTabToSession(
  tabId: number,
  tabs: TabsApiLike,
  run: ActiveRunState | null,
  idleAttachedTabs: Set<number>,
  policy: DomainPolicyConfig,
): Promise<Browser.tabs.Tab> {
  const tab = await tabs.get(tabId);
  assertAllowedTabUrl(tab.url, policy);
  if (run) {
    if (tab.incognito === true) run.hasIncognitoTab = true;
    recordKnownHttpUrl(run, tab.url);
    run.attachedTabs.add(tabId);
    await run.driver.attachTab(tabId);
    await syncDnrTrackedTabs(run);
  } else {
    idleAttachedTabs.add(tabId);
  }
  return tab;
}

export async function adoptIdleAttachedTabs(
  idleAttachedTabs: Set<number>,
  primaryTabId: number,
  tabs: TabsApiLike,
  run: ActiveRunState,
): Promise<void> {
  const candidates = [...idleAttachedTabs];
  idleAttachedTabs.clear();
  for (const tabId of candidates) {
    if (tabId === primaryTabId) continue;
    try {
      await attachTabToSession(
        tabId,
        tabs,
        run,
        idleAttachedTabs,
        run.domainPolicy,
      );
    } catch (err) {
      if (err instanceof AgentDomainBlockedError) throw err;
    }
  }
}

export async function reattachCheckpointTabs(
  tabIds: readonly number[],
  preferredTabId: number | undefined,
  sessionId: string,
  domainPolicy: DomainPolicyConfig,
  runState: ActiveRunState,
  attachTab: (
    tabId: number,
    policy?: DomainPolicyConfig,
  ) => Promise<Browser.tabs.Tab>,
): Promise<number> {
  for (const tabId of tabIds) {
    try {
      await attachTab(tabId, domainPolicy);
    } catch (err) {
      if (err instanceof AgentDomainBlockedError) throw err;
    }
  }
  const activeTabId =
    preferredTabId !== undefined && runState.attachedTabs.has(preferredTabId)
      ? preferredTabId
      : Array.from(runState.attachedTabs)[0];
  if (activeTabId === undefined)
    throw new Error(
      `Cannot resume session "${sessionId}": no attached tabs remain open.`,
    );
  return activeTabId;
}

type NavGateFn = (
  cls: ActionClassification,
  destUrl: string,
) => Promise<
  | { readonly proceed: true }
  | { readonly proceed: false; readonly outcome: ToolExecutionOutcome }
>;

export function failIfBlockedUrl(
  url: string,
  policy: DomainPolicyConfig,
  out: OutcomeBuilders,
  fallbackDetail: string,
  tabId?: number,
): ToolExecutionOutcome | null {
  const decision = evaluateDomainPolicy(url, policy);
  return decision.allowed
    ? null
    : out.fail(
        decision.reason ?? 'DOMAIN_BLOCKED',
        decision.detail ?? fallbackDetail,
        {},
        tabId,
      );
}

export async function executeManageTabsCall(
  run: ActiveRunState,
  tabs: TabsApiLike,
  call: Extract<ParsedToolCall, { tool: 'manage_tabs' }>,
  state: { activeTabId: number },
  gateNav: NavGateFn,
  out: OutcomeBuilders,
): Promise<ToolExecutionOutcome> {
  const { action } = call.payload;
  if (action === 'list') {
    const tabsList: DriverTabInfo[] = [];
    for (const id of run.attachedTabs) {
      try {
        const t = await tabs.get(id);
        tabsList.push({
          tabId: t.id ?? id,
          windowId: t.windowId ?? -1,
          url: redactUrl(t.url ?? ''),
          title: redactText(t.title ?? ''),
          active: Boolean(t.active),
          incognito: Boolean(t.incognito),
        });
      } catch {
        run.attachedTabs.delete(id);
      }
    }
    return out.ok(
      `Listed ${tabsList.length} attached tab(s).`,
      redactReceipt<ManageTabsResult>({ tabs: tabsList }),
      { tabId: undefined },
    );
  }

  if (action === 'create') {
    const url = call.payload.url;
    if (url) {
      const blocked = failIfBlockedUrl(
        url,
        run.domainPolicy,
        out,
        'Target URL blocked by domain policy.',
      );
      if (blocked) return blocked;
      const pageUrl =
        (await resolveActiveTabUrl(run, tabs, state.activeTabId)) ||
        run.lastKnownUrl;
      let cls = classifyAction(
        { pageUrl, targetUrl: url },
        { action: 'manage_tabs', pageUrl, targetUrl: url },
      );
      if (
        cls.level === 'allow' &&
        url !== 'about:blank' &&
        !isHttpUrl(pageUrl)
      ) {
        cls = {
          level: 'confirm',
          reasons: ['CROSS_ORIGIN_NAVIGATION'],
          summary: `User confirmation required: open new tab at ${redactUrl(url)} without an active origin`,
          snapshot: cls.snapshot,
        };
      }
      const gate = await gateNav(cls, url);
      if (!gate.proceed) return gate.outcome;
    }

    const res = await run.driver.manageTabs({
      action: 'create',
      url,
      active: call.payload.active ?? true,
    });
    if (res.tab && res.tab.tabId >= 0) {
      if (res.tab.incognito) run.hasIncognitoTab = true;
      run.attachedTabs.add(res.tab.tabId);
      state.activeTabId = res.tab.tabId;
      await syncDnrTrackedTabs(run);
    }
    return out.ok(`Created tab ${res.tab?.tabId ?? -1}.`, redactReceipt(res), {
      tabId: res.tab?.tabId,
    });
  }

  const reqTabId = call.payload.tabId as number;
  if (!run.attachedTabs.has(reqTabId)) {
    return out.fail(
      'TAB_NOT_ATTACHED',
      `Tab ${reqTabId} is not in the explicitly attached session tab set.`,
      {},
      reqTabId,
    );
  }
  const res = await run.driver.manageTabs({ action, tabId: reqTabId });
  if (action === 'activate') state.activeTabId = reqTabId;
  else if (action === 'close') {
    run.attachedTabs.delete(reqTabId);
    run.lastSnapshots.delete(reqTabId);
    await syncDnrTrackedTabs(run);
  }
  return out.ok(
    `Executed manage_tabs.${action} on tab ${reqTabId}.`,
    redactReceipt(res),
    { tabId: reqTabId },
  );
}

export async function createIsolatedContainerTab(
  options: ContainerTabOptions,
  tabs: TabsApiLike,
  contextualIdentities: ContextualIdentitiesApiLike | null,
  domainPolicy: DomainPolicyConfig,
  attachTab: (
    tabId: number,
    policy?: DomainPolicyConfig,
  ) => Promise<Browser.tabs.Tab>,
): Promise<ContainerTabResult> {
  assertAllowedTabUrl(options.url, domainPolicy);
  let cookieStoreId: string | undefined;
  if (contextualIdentities) {
    const existing = await contextualIdentities.query({ name: 'BYOK Agent' });
    const identity =
      existing[0] ??
      (await contextualIdentities.create({
        name: 'BYOK Agent',
        color: 'blue',
        icon: 'circle',
      }));
    cookieStoreId = identity.cookieStoreId;
  }
  const isolated = cookieStoreId !== undefined;
  const created = await tabs.create({
    url: options.url,
    active: options.active ?? true,
    ...(isolated ? { cookieStoreId } : {}),
  });
  const tabId = created.id ?? -1;
  if (tabId < 0) {
    throw new Error(
      isolated
        ? 'Failed to create isolated container tab.'
        : 'Failed to create browser tab.',
    );
  }
  await attachTab(tabId, domainPolicy);
  return {
    tabId,
    isolated,
    ...(isolated ? { cookieStoreId } : {}),
    incognito: Boolean(created.incognito),
  };
}

export async function activateRunSessionGuards(
  run: ActiveRunState,
  goal: string,
  resumed: boolean,
  dnrAdapter: DnrApiAdapter | undefined,
  tabs: TabsApiLike,
  emit: (event: OrchestratorEvent) => void,
): Promise<() => Promise<void>> {
  const dnrManager =
    run.attachedTabs.size > 0
      ? new DnrPolicyManager(run.domainPolicy, {
          tabIds: Array.from(run.attachedTabs),
          dnr: dnrAdapter,
          tabs,
          onBlockedNavigation: (event) =>
            emit({
              type: 'blocked_navigation',
              sessionId: run.sessionId,
              event,
            }),
        })
      : null;
  run.dnrManager = dnrManager;
  const onTabRemoved = (removedTabId: number) => {
    if (!run.attachedTabs.has(removedTabId)) return;
    run.attachedTabs.delete(removedTabId);
    run.lastSnapshots.delete(removedTabId);
    void syncDnrTrackedTabs(run).catch(() => {});
  };
  tabs.onRemoved?.addListener(onTabRemoved);
  if (dnrManager) await dnrManager.activate();
  emit({
    type: 'run_started',
    sessionId: run.sessionId,
    goal,
    mode: run.mode,
    resumed,
    attachedTabIds: Array.from(run.attachedTabs),
    hasIncognitoTab: run.hasIncognitoTab,
  });
  return async () => {
    tabs.onRemoved?.removeListener(onTabRemoved);
    if (dnrManager) await dnrManager.deactivate().catch(() => {});
    run.dnrManager = null;
  };
}
