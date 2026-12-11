import { type Browser, browser } from 'wxt/browser';
import {
  installDialogGuard,
  readAndClearDialogEvents,
  uninstallDialogGuard,
} from '../injected/dialog-guard';
import { getErrorMessage } from '../shared/errors';
import {
  assertAllowedPageUrl,
  DriverPermissionError,
  isPermissionErrorMessage,
  isUrlAllowed,
  parseFrameIdFromRef,
  TabNotActiveError,
} from './errors';
import {
  collectTabSensitiveLayout,
  distillTabFrames,
  invokePageEngine,
} from './frame-distillation';
import { captureAndMaskScreenshot } from './screenshot';
import type {
  ActionReceipt,
  ActuatorCommand,
  BrowserDriver,
  DialogEvent,
  DriverTabInfo,
  ManageTabsParams,
  ManageTabsResult,
  NavigateParams,
  PageSnapshot,
  ReadPageOptions,
  ScreenshotOptions,
  ScreenshotResult,
} from './types';

export {
  DriverPermissionError,
  RestrictedSurfaceError,
  TabNotActiveError,
} from './errors';

function toDriverTabInfo(tab: Browser.tabs.Tab): DriverTabInfo {
  return {
    tabId: tab.id ?? -1,
    windowId: tab.windowId ?? -1,
    url: tab.url ?? '',
    title: tab.title ?? '',
    active: Boolean(tab.active),
    incognito: Boolean(tab.incognito),
  };
}

async function executeInMainWorld<T>(
  tabId: number,
  func: () => T,
  injectImmediately = false,
): Promise<Array<Browser.scripting.InjectionResult<T>>> {
  const run = (allFrames: boolean) =>
    browser.scripting.executeScript({
      target: allFrames ? { tabId, allFrames: true } : { tabId, frameIds: [0] },
      world: 'MAIN',
      ...(injectImmediately ? { injectImmediately: true } : {}),
      func,
    });
  try {
    return await run(true);
  } catch {
    return await run(false);
  }
}

export class ZeroCdpDriver implements BrowserDriver {
  readonly name = 'zero-cdp';
  private readonly attachedTabs = new Set<number>();
  private readonly warmFrames = new Set<string>();
  private committedListener:
    | ((
        details: Browser.webNavigation.WebNavigationTransitionCallbackDetails,
      ) => void)
    | null = null;
  private removedListener: ((tabId: number) => void) | null = null;

  getAttachedTabs(): ReadonlySet<number> {
    return this.attachedTabs;
  }

  private clearWarmFramesForTab(tabId: number): void {
    const prefix = `${tabId}:`;
    for (const key of this.warmFrames) {
      if (key.startsWith(prefix)) this.warmFrames.delete(key);
    }
  }

  private ensureListeners(): void {
    if (!this.committedListener && browser.webNavigation?.onCommitted) {
      this.committedListener = (details) => {
        if (!this.attachedTabs.has(details.tabId)) return;
        this.warmFrames.delete(`${details.tabId}:${details.frameId}`);
        if (!details.url || !isUrlAllowed(details.url)) return;
        void browser.scripting
          .executeScript({
            target: { tabId: details.tabId, frameIds: [details.frameId] },
            world: 'MAIN',
            injectImmediately: true,
            func: installDialogGuard,
          })
          .catch(() => {});
      };
      browser.webNavigation.onCommitted.addListener(this.committedListener);
    }
    if (!this.removedListener && browser.tabs?.onRemoved) {
      this.removedListener = (tabId) => {
        if (!this.attachedTabs.has(tabId)) return;
        this.attachedTabs.delete(tabId);
        this.clearWarmFramesForTab(tabId);
        this.teardownListenersIfIdle();
      };
      browser.tabs.onRemoved.addListener(this.removedListener);
    }
  }

  private teardownListenersIfIdle(): void {
    if (this.attachedTabs.size > 0) return;
    if (this.committedListener) {
      browser.webNavigation?.onCommitted?.removeListener(
        this.committedListener,
      );
      this.committedListener = null;
    }
    if (this.removedListener) {
      browser.tabs?.onRemoved?.removeListener(this.removedListener);
      this.removedListener = null;
    }
  }

  private async attachTabWithTab(tab: Browser.tabs.Tab): Promise<void> {
    const tabId = tab.id ?? -1;
    if (tab.url) assertAllowedPageUrl(tab.url);
    this.attachedTabs.add(tabId);
    this.ensureListeners();
    try {
      await executeInMainWorld(tabId, installDialogGuard, true);
    } catch {
      // Tab may still be navigating or lack host permission on frame 0.
    }
  }

  async attachTab(tabId: number): Promise<void> {
    await this.attachTabWithTab(await browser.tabs.get(tabId));
  }

  async detachTab(tabId: number): Promise<void> {
    if (!this.attachedTabs.has(tabId)) return;
    this.attachedTabs.delete(tabId);
    this.clearWarmFramesForTab(tabId);
    try {
      await executeInMainWorld(tabId, uninstallDialogGuard);
    } catch {
      // Tab may already be closed or navigated to a restricted surface.
    }
    this.teardownListenersIfIdle();
  }

  async readDialogEvents(tabId: number): Promise<DialogEvent[]> {
    try {
      const results = await executeInMainWorld(tabId, readAndClearDialogEvents);
      return results.flatMap((entry) =>
        Array.isArray(entry.result) ? entry.result : [],
      );
    } catch {
      return [];
    }
  }

  async readPage(
    tabId: number,
    options?: ReadPageOptions,
  ): Promise<PageSnapshot> {
    const tab = await browser.tabs.get(tabId);
    assertAllowedPageUrl(tab.url ?? '');
    if (!this.attachedTabs.has(tabId)) await this.attachTabWithTab(tab);

    const distilled = await distillTabFrames(tab, options, this.warmFrames);
    return {
      tabId,
      url: tab.url ?? '',
      title: tab.title ?? '',
      timestamp: Date.now(),
      ...distilled,
      dialogEvents: await this.readDialogEvents(tabId),
    };
  }

  async actuate(
    tabId: number,
    command: ActuatorCommand,
  ): Promise<ActionReceipt> {
    const tab = await browser.tabs.get(tabId);
    assertAllowedPageUrl(tab.url ?? '');
    if (!this.attachedTabs.has(tabId)) await this.attachTabWithTab(tab);

    const ref = 'ref' in command && command.ref ? command.ref : 'document';
    const frameId = parseFrameIdFromRef(
      'ref' in command ? command.ref : undefined,
    );

    let receipt: ActionReceipt | undefined;
    try {
      receipt = await invokePageEngine<ActionReceipt>(
        tabId,
        frameId,
        'actuate',
        command,
        this.warmFrames,
      );
    } catch (err) {
      const msg = getErrorMessage(err);
      if (isPermissionErrorMessage(msg)) throw new DriverPermissionError(msg);
      throw err;
    }

    const finalReceipt: ActionReceipt = receipt ?? {
      dispatched: false,
      effect: 'none',
      postcondition: 'unmet',
      ref,
      action: command.kind,
      errorCode: 'EXECUTION_FAILED',
      errorMessage: 'Actuator script returned no receipt.',
    };
    const dialogEvents = await this.readDialogEvents(tabId);
    if (dialogEvents.length > 0) finalReceipt.dialogEvents = dialogEvents;
    return finalReceipt;
  }

  async navigate(
    params: NavigateParams,
  ): Promise<{ url: string; title: string }> {
    assertAllowedPageUrl(params.url);
    const { tabId, url, waitUntil = 'complete' } = params;
    this.clearWarmFramesForTab(tabId);

    const navEvent =
      waitUntil === 'domcontentloaded'
        ? browser.webNavigation?.onDOMContentLoaded
        : browser.webNavigation?.onCompleted;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cleanup = (): void => {};

    const waitForLoad = new Promise<void>((resolve) => {
      const done = () => {
        cleanup();
        resolve();
      };
      const onNav = (
        d: Browser.webNavigation.WebNavigationFramedCallbackDetails,
      ) => {
        if (d.tabId === tabId && d.frameId === 0) done();
      };
      const onTabUpdated = (id: number, info: Browser.tabs.OnUpdatedInfo) => {
        if (id === tabId && info.status === 'complete') done();
      };
      cleanup = () => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        navEvent?.removeListener(onNav);
        browser.tabs?.onUpdated?.removeListener(onTabUpdated);
      };
      navEvent?.addListener(onNav);
      browser.tabs?.onUpdated?.addListener(onTabUpdated);
      timer = setTimeout(done, 30_000);
    });

    try {
      await browser.tabs.update(tabId, { url });
      await waitForLoad;
    } finally {
      cleanup();
    }

    this.clearWarmFramesForTab(tabId);
    const updated = await browser.tabs.get(tabId);
    if (this.attachedTabs.has(tabId)) {
      await this.attachTabWithTab(updated).catch(() => {});
    }
    return { url: updated.url ?? url, title: updated.title ?? '' };
  }

  async manageTabs(params: ManageTabsParams): Promise<ManageTabsResult> {
    switch (params.action) {
      case 'create': {
        if (params.url !== undefined) assertAllowedPageUrl(params.url);
        const created = await browser.tabs.create({
          url: params.url,
          active: params.active ?? true,
        });
        if (created.id !== undefined) {
          await this.attachTabWithTab(created).catch(() => {});
        }
        return { tab: toDriverTabInfo(created) };
      }
      case 'activate': {
        if (params.tabId === undefined) {
          throw new Error('tabId is required for manage_tabs activate.');
        }
        const updated =
          (await browser.tabs.update(params.tabId, { active: true })) ??
          (await browser.tabs.get(params.tabId));
        return { tab: toDriverTabInfo(updated) };
      }
      case 'close': {
        if (params.tabId === undefined) {
          throw new Error('tabId is required for manage_tabs close.');
        }
        await this.detachTab(params.tabId);
        await browser.tabs.remove(params.tabId);
        return { closedTabId: params.tabId };
      }
      case 'list': {
        const tabs: DriverTabInfo[] = [];
        for (const id of this.attachedTabs) {
          try {
            tabs.push(toDriverTabInfo(await browser.tabs.get(id)));
          } catch {
            this.attachedTabs.delete(id);
            this.clearWarmFramesForTab(id);
          }
        }
        return { tabs };
      }
    }
  }

  private async assertTabIsActiveInWindow(
    tabId: number,
  ): Promise<Browser.tabs.Tab> {
    const tab = await browser.tabs.get(tabId);
    assertAllowedPageUrl(tab.url ?? '');
    if (!tab.active) {
      throw new TabNotActiveError(
        `Tab ${tabId} is not active in window ${tab.windowId ?? -1}; refusing captureVisibleTab.`,
      );
    }
    if (typeof browser.tabs.query === 'function') {
      const activeTabs = await browser.tabs.query({
        active: true,
        windowId: tab.windowId,
      });
      if (activeTabs.length > 0 && !activeTabs.some((t) => t.id === tabId)) {
        throw new TabNotActiveError(
          `Tab ${tabId} is no longer the active tab in window ${tab.windowId ?? -1}.`,
        );
      }
    }
    return tab;
  }

  async captureView(
    tabId: number,
    options?: ScreenshotOptions,
  ): Promise<ScreenshotResult> {
    const tab = await this.assertTabIsActiveInWindow(tabId);
    if (!this.attachedTabs.has(tabId)) await this.attachTabWithTab(tab);

    let sensitiveRects = options?.sensitiveRects;
    let devicePixelRatio = options?.devicePixelRatio;
    if (!sensitiveRects || devicePixelRatio === undefined) {
      const layout = await collectTabSensitiveLayout(tab, this.warmFrames);
      devicePixelRatio ??= layout.devicePixelRatio;
      sensitiveRects ??= layout.sensitiveRects;
    }

    return captureAndMaskScreenshot(
      tabId,
      {
        ...options,
        sensitiveRects: sensitiveRects ?? [],
        devicePixelRatio: devicePixelRatio ?? 1,
      },
      {
        afterCapture: () =>
          this.assertTabIsActiveInWindow(tabId).then(() => {}),
      },
    );
  }
}

export function createZeroCdpDriver(): BrowserDriver {
  return new ZeroCdpDriver();
}
