import { type Browser, browser } from 'wxt/browser';
import { actuateInFrame } from '../injected/actuator';
import {
  installDialogGuard,
  readAndClearDialogEvents,
  uninstallDialogGuard,
} from '../injected/dialog-guard';
import { type DistillFrameResult, distillFrame } from '../injected/distiller';
import { captureAndMaskScreenshot } from './screenshot';
import type {
  ActionReceipt,
  ActuatorCommand,
  BrowserDriver,
  DialogEvent,
  DistilledElement,
  DriverTabInfo,
  FrameSnapshot,
  ManageTabsParams,
  ManageTabsResult,
  NavigateParams,
  PageSnapshot,
  ReadPageOptions,
  Rect,
  ScreenshotOptions,
  ScreenshotResult,
  SkippedFrameInfo,
} from './types';

export class RestrictedSurfaceError extends Error {
  readonly code = 'RESTRICTED_SURFACE' as const;

  constructor(message: string) {
    super(message);
    this.name = 'RestrictedSurfaceError';
  }
}

export class DriverPermissionError extends Error {
  readonly code = 'PERMISSION_DENIED' as const;

  constructor(message: string) {
    super(message);
    this.name = 'DriverPermissionError';
  }
}

export class TabNotActiveError extends Error {
  readonly code = 'TAB_NOT_ACTIVE' as const;

  constructor(message: string) {
    super(message);
    this.name = 'TabNotActiveError';
  }
}

const ALLOWED_SCHEMES = new Set(['http:', 'https:']);

const RESTRICTED_EXTENSION_STORE_HOSTS = new Set([
  'chromewebstore.google.com',
  'addons.mozilla.org',
]);

export function assertAllowedPageUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new RestrictedSurfaceError(`Invalid or unparseable URL: "${rawUrl}"`);
  }

  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    throw new RestrictedSurfaceError(
      `Restricted URL scheme "${parsed.protocol}" is blocked.`,
    );
  }

  const host = parsed.hostname.replace(/\.+$/, '').toLowerCase();
  if (RESTRICTED_EXTENSION_STORE_HOSTS.has(host)) {
    throw new RestrictedSurfaceError(
      `Restricted browser store surface "${host}" is blocked.`,
    );
  }
  if (host === 'chrome.google.com' && parsed.pathname.startsWith('/webstore')) {
    throw new RestrictedSurfaceError(
      'Restricted browser store surface "chrome.google.com/webstore" is blocked.',
    );
  }
  if (
    host === 'microsoftedge.microsoft.com' &&
    parsed.pathname.startsWith('/addons')
  ) {
    throw new RestrictedSurfaceError(
      'Restricted browser store surface "microsoftedge.microsoft.com/addons" is blocked.',
    );
  }

  return parsed;
}

function isUrlAllowed(rawUrl: string): boolean {
  try {
    assertAllowedPageUrl(rawUrl);
    return true;
  } catch {
    return false;
  }
}

function parseFrameIdFromRef(ref?: string): number {
  if (!ref) return 0;
  const match = /^f(\d+)_e\d+$/.exec(ref);
  if (!match?.[1]) return 0;
  return Number.parseInt(match[1], 10);
}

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

function isPermissionErrorMessage(message: string): boolean {
  return /permission|cannot access|missing host|not allowed|host permission/i.test(
    message,
  );
}

function extractErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class ZeroCdpDriver implements BrowserDriver {
  readonly name = 'zero-cdp';
  private readonly attachedTabs = new Set<number>();
  private committedListener:
    | ((
        details: Browser.webNavigation.WebNavigationTransitionCallbackDetails,
      ) => void)
    | null = null;
  private removedListener: ((tabId: number) => void) | null = null;

  getAttachedTabs(): ReadonlySet<number> {
    return this.attachedTabs;
  }

  private ensureListeners(): void {
    if (!this.committedListener && browser.webNavigation?.onCommitted) {
      this.committedListener = (details) => {
        if (!this.attachedTabs.has(details.tabId)) return;
        if (!details.url || !isUrlAllowed(details.url)) return;
        void browser.scripting
          .executeScript({
            target: {
              tabId: details.tabId,
              frameIds: [details.frameId],
            },
            world: 'MAIN',
            injectImmediately: true,
            func: installDialogGuard,
          })
          .catch(() => {
            // Frame may have closed or lack host permission.
          });
      };
      browser.webNavigation.onCommitted.addListener(this.committedListener);
    }

    if (!this.removedListener && browser.tabs?.onRemoved) {
      this.removedListener = (tabId) => {
        if (this.attachedTabs.has(tabId)) {
          this.attachedTabs.delete(tabId);
          this.teardownListenersIfIdle();
        }
      };
      browser.tabs.onRemoved.addListener(this.removedListener);
    }
  }

  private teardownListenersIfIdle(): void {
    if (this.attachedTabs.size > 0) return;
    if (this.committedListener && browser.webNavigation?.onCommitted) {
      browser.webNavigation.onCommitted.removeListener(this.committedListener);
      this.committedListener = null;
    }
    if (this.removedListener && browser.tabs?.onRemoved) {
      browser.tabs.onRemoved.removeListener(this.removedListener);
      this.removedListener = null;
    }
  }

  async attachTab(tabId: number): Promise<void> {
    const tab = await browser.tabs.get(tabId);
    if (tab.url) {
      assertAllowedPageUrl(tab.url);
    }
    this.attachedTabs.add(tabId);
    this.ensureListeners();

    try {
      await browser.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: 'MAIN',
        injectImmediately: true,
        func: installDialogGuard,
      });
    } catch {
      // Fall back to top frame if a cross-origin subframe lacks host permission.
      try {
        await browser.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          world: 'MAIN',
          injectImmediately: true,
          func: installDialogGuard,
        });
      } catch {
        // Tab may still be navigating to an allowed URL.
      }
    }
  }

  async detachTab(tabId: number): Promise<void> {
    if (!this.attachedTabs.has(tabId)) return;
    this.attachedTabs.delete(tabId);
    try {
      await browser.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: 'MAIN',
        func: uninstallDialogGuard,
      });
    } catch {
      // Tab may already be closed or navigated to a restricted surface.
    }
    this.teardownListenersIfIdle();
  }

  async readDialogEvents(tabId: number): Promise<DialogEvent[]> {
    try {
      const results = await browser.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: 'MAIN',
        func: readAndClearDialogEvents,
      });
      const events: DialogEvent[] = [];
      for (const entry of results) {
        if (Array.isArray(entry.result)) {
          events.push(...entry.result);
        }
      }
      return events;
    } catch {
      try {
        const topResults = await browser.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          world: 'MAIN',
          func: readAndClearDialogEvents,
        });
        const entry = topResults[0];
        return Array.isArray(entry?.result) ? entry.result : [];
      } catch {
        return [];
      }
    }
  }

  private async getAccessibleFrames(tab: Browser.tabs.Tab): Promise<{
    injectable: Array<{ frameId: number; parentFrameId: number; url: string }>;
    skipped: SkippedFrameInfo[];
    frameEnumerationIncomplete: boolean;
  }> {
    const tabId = tab.id ?? -1;
    const skipped: SkippedFrameInfo[] = [];
    let rawFrames: Browser.webNavigation.GetAllFrameResultDetails[] | null =
      null;
    let frameEnumerationFailed = false;

    try {
      rawFrames = await browser.webNavigation.getAllFrames({ tabId });
    } catch {
      rawFrames = null;
      frameEnumerationFailed = true;
    }

    if (!rawFrames || rawFrames.length === 0) {
      return {
        injectable: [
          {
            frameId: 0,
            parentFrameId: -1,
            url: tab.url ?? '',
          },
        ],
        skipped,
        frameEnumerationIncomplete: true,
      };
    }

    const injectable: Array<{
      frameId: number;
      parentFrameId: number;
      url: string;
    }> = [];

    for (const f of rawFrames) {
      if (f.errorOccurred) {
        skipped.push({
          frameId: f.frameId,
          url: f.url,
          reason: 'injection-failed',
          detail: 'Frame navigation errorOccurred',
        });
        continue;
      }
      if (f.url && !isUrlAllowed(f.url)) {
        skipped.push({
          frameId: f.frameId,
          url: f.url,
          reason: 'restricted-scheme',
        });
        continue;
      }
      injectable.push({
        frameId: f.frameId,
        parentFrameId: f.parentFrameId,
        url: f.url,
      });
    }

    return {
      injectable,
      skipped,
      frameEnumerationIncomplete: frameEnumerationFailed,
    };
  }

  async readPage(
    tabId: number,
    options?: ReadPageOptions,
  ): Promise<PageSnapshot> {
    const tab = await browser.tabs.get(tabId);
    assertAllowedPageUrl(tab.url ?? '');
    if (!this.attachedTabs.has(tabId)) {
      await this.attachTab(tabId);
    }

    const { injectable, skipped } = await this.getAccessibleFrames(tab);
    const frames: FrameSnapshot[] = [];
    const elements: DistilledElement[] = [];
    const sensitiveRects: Rect[] = [];

    const settled = await Promise.allSettled(
      injectable.map(async (frame) => {
        const res = await browser.scripting.executeScript({
          target: { tabId, frameIds: [frame.frameId] },
          func: distillFrame,
          args: [
            {
              frameId: frame.frameId,
              parentFrameId: frame.parentFrameId,
              maxElements: options?.maxElements,
              includeHidden: options?.includeHidden,
            },
          ],
        });
        const first = res[0]?.result as DistillFrameResult | undefined;
        return { frame, result: first };
      }),
    );

    for (let i = 0; i < settled.length; i += 1) {
      const outcome = settled[i];
      const frameMeta = injectable[i];
      if (!outcome || !frameMeta) continue;

      if (outcome.status === 'rejected') {
        const msg = extractErrorMessage(outcome.reason);
        const reason = isPermissionErrorMessage(msg)
          ? 'permission-denied'
          : 'injection-failed';
        if (frameMeta.frameId === 0) {
          if (reason === 'permission-denied') {
            throw new DriverPermissionError(msg);
          }
          throw new Error(msg);
        }
        skipped.push({
          frameId: frameMeta.frameId,
          url: frameMeta.url,
          reason,
          detail: msg,
        });
        continue;
      }

      const payload = outcome.value.result;
      if (!payload) {
        if (frameMeta.frameId === 0) {
          throw new Error('Top frame distillation returned no result.');
        }
        skipped.push({
          frameId: frameMeta.frameId,
          url: frameMeta.url,
          reason: 'injection-failed',
        });
        continue;
      }

      if (payload.skipped) {
        skipped.push({
          frameId: payload.frameId,
          url: payload.url || frameMeta.url,
          reason: payload.reason,
        });
        continue;
      }

      const { skipped: _skippedFlag, ...snapshot } = payload;
      frames.push(snapshot);
      elements.push(...snapshot.elements);
      sensitiveRects.push(...snapshot.sensitiveRects);
    }

    const dialogEvents = await this.readDialogEvents(tabId);

    return {
      tabId,
      url: tab.url ?? '',
      title: tab.title ?? '',
      timestamp: Date.now(),
      frames,
      elements,
      sensitiveRects,
      skippedFrames: skipped,
      dialogEvents,
    };
  }

  async actuate(
    tabId: number,
    command: ActuatorCommand,
  ): Promise<ActionReceipt> {
    const tab = await browser.tabs.get(tabId);
    assertAllowedPageUrl(tab.url ?? '');
    if (!this.attachedTabs.has(tabId)) {
      await this.attachTab(tabId);
    }

    const ref = 'ref' in command && command.ref ? command.ref : 'document';
    const frameId = parseFrameIdFromRef(
      'ref' in command ? command.ref : undefined,
    );

    let results: Array<Browser.scripting.InjectionResult<ActionReceipt>>;
    try {
      results = await browser.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        func: actuateInFrame,
        args: [command],
      });
    } catch (err) {
      const msg = extractErrorMessage(err);
      if (isPermissionErrorMessage(msg)) {
        throw new DriverPermissionError(msg);
      }
      throw err;
    }

    const receipt: ActionReceipt = results[0]?.result ?? {
      dispatched: false,
      effect: 'none',
      postcondition: 'unmet',
      ref,
      action: command.kind,
      errorCode: 'EXECUTION_FAILED',
      errorMessage: 'Actuator script returned no receipt.',
    };

    const dialogEvents = await this.readDialogEvents(tabId);
    if (dialogEvents.length > 0) {
      receipt.dialogEvents = dialogEvents;
    }

    return receipt;
  }

  async navigate(
    params: NavigateParams,
  ): Promise<{ url: string; title: string }> {
    assertAllowedPageUrl(params.url);
    const { tabId, url, waitUntil = 'complete' } = params;

    const NAVIGATION_TIMEOUT_MS = 30_000;

    const waitForLoad = new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (
          waitUntil === 'domcontentloaded' &&
          browser.webNavigation?.onDOMContentLoaded
        ) {
          browser.webNavigation.onDOMContentLoaded.removeListener(onNav);
        } else if (browser.webNavigation?.onCompleted) {
          browser.webNavigation.onCompleted.removeListener(onNav);
        }
        browser.tabs?.onUpdated?.removeListener(onTabUpdated);
      };

      const onNav = (
        details: Browser.webNavigation.WebNavigationFramedCallbackDetails,
      ) => {
        if (details.tabId === tabId && details.frameId === 0) {
          cleanup();
          resolve();
        }
      };

      const onTabUpdated = (
        updatedTabId: number,
        changeInfo: Browser.tabs.OnUpdatedInfo,
      ) => {
        if (updatedTabId === tabId && changeInfo.status === 'complete') {
          cleanup();
          resolve();
        }
      };

      if (
        waitUntil === 'domcontentloaded' &&
        browser.webNavigation?.onDOMContentLoaded
      ) {
        browser.webNavigation.onDOMContentLoaded.addListener(onNav);
      } else if (browser.webNavigation?.onCompleted) {
        browser.webNavigation.onCompleted.addListener(onNav);
      }
      browser.tabs?.onUpdated?.addListener(onTabUpdated);

      timer = setTimeout(() => {
        cleanup();
        resolve();
      }, NAVIGATION_TIMEOUT_MS);
    });

    await browser.tabs.update(tabId, { url });
    await waitForLoad;

    if (this.attachedTabs.has(tabId)) {
      await this.attachTab(tabId).catch(() => {});
    }

    const updated = await browser.tabs.get(tabId);
    return {
      url: updated.url ?? url,
      title: updated.title ?? '',
    };
  }

  async manageTabs(params: ManageTabsParams): Promise<ManageTabsResult> {
    switch (params.action) {
      case 'create': {
        if (params.url !== undefined) {
          assertAllowedPageUrl(params.url);
        }
        const created = await browser.tabs.create({
          url: params.url,
          active: params.active ?? true,
        });
        if (created.id !== undefined) {
          await this.attachTab(created.id).catch(() => {});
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
            const t = await browser.tabs.get(id);
            tabs.push(toDriverTabInfo(t));
          } catch {
            this.attachedTabs.delete(id);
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
      if (
        activeTabs.length > 0 &&
        !activeTabs.some((activeTab) => activeTab.id === tabId)
      ) {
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
    if (!this.attachedTabs.has(tabId)) {
      await this.attachTab(tabId);
    }

    let sensitiveRects = options?.sensitiveRects;
    let devicePixelRatio = options?.devicePixelRatio;

    if (!sensitiveRects || devicePixelRatio === undefined) {
      const { injectable, skipped, frameEnumerationIncomplete } =
        await this.getAccessibleFrames(tab);

      if (frameEnumerationIncomplete) {
        throw new Error(
          'Screenshot aborted (screenshot-mask-incomplete): webNavigation.getAllFrames failed or returned no frames.',
        );
      }

      const settled = await Promise.allSettled(
        injectable.map(async (frame) => {
          const res = await browser.scripting.executeScript({
            target: { tabId, frameIds: [frame.frameId] },
            func: distillFrame,
            args: [
              {
                frameId: frame.frameId,
                parentFrameId: frame.parentFrameId,
                maxElements: 300,
              },
            ],
          });
          return {
            frame,
            result: res[0]?.result as DistillFrameResult | undefined,
          };
        }),
      );

      let topSnapshot: FrameSnapshot | null = null;
      const childSnapshots: Array<{ url: string; snapshot: FrameSnapshot }> =
        [];
      let hasInaccessibleChildFrame = skipped.some(
        (s) => s.reason !== 'tracking-size',
      );
      const inaccessibleUrls = new Set(
        skipped
          .filter((s) => s.reason !== 'tracking-size' && s.url)
          .map((s) => s.url as string),
      );

      for (let i = 0; i < settled.length; i += 1) {
        const outcome = settled[i];
        const frameMeta = injectable[i];
        if (!outcome || !frameMeta) continue;

        if (outcome.status === 'rejected') {
          const msg = extractErrorMessage(outcome.reason);
          if (frameMeta.frameId === 0) {
            if (isPermissionErrorMessage(msg)) {
              throw new DriverPermissionError(msg);
            }
            throw new Error(
              `Screenshot aborted: top-frame sensitive pre-scan failed (${msg}).`,
            );
          }
          hasInaccessibleChildFrame = true;
          if (frameMeta.url) inaccessibleUrls.add(frameMeta.url);
          continue;
        }

        const payload = outcome.value.result;
        if (!payload) {
          if (frameMeta.frameId === 0) {
            throw new Error(
              'Screenshot aborted: top-frame sensitive pre-scan returned no result.',
            );
          }
          hasInaccessibleChildFrame = true;
          if (frameMeta.url) inaccessibleUrls.add(frameMeta.url);
          continue;
        }

        if (payload.skipped) {
          continue;
        }

        const { skipped: _skippedFlag, ...snapshot } = payload;
        if (frameMeta.frameId === 0) {
          topSnapshot = snapshot;
        } else {
          childSnapshots.push({ url: frameMeta.url, snapshot });
        }
      }

      if (!topSnapshot) {
        throw new Error(
          'Screenshot aborted: top-frame sensitive pre-scan produced no snapshot.',
        );
      }

      if (devicePixelRatio === undefined) {
        devicePixelRatio = topSnapshot.viewport.devicePixelRatio;
      }

      if (!sensitiveRects) {
        const collectedRects: Rect[] = [...topSnapshot.sensitiveRects];
        const topIframes = topSnapshot.iframeRects ?? [];
        const maskedIframeIndices = new Set<number>();

        for (const child of childSnapshots) {
          if (child.snapshot.sensitiveRects.length === 0) continue;
          const matchingIndices: number[] = [];
          for (let idx = 0; idx < topIframes.length; idx += 1) {
            if (topIframes[idx]?.url === child.url) {
              matchingIndices.push(idx);
            }
          }

          if (matchingIndices.length === 1) {
            const iframeRect = topIframes[matchingIndices[0] as number]?.rect;
            if (iframeRect) {
              for (const r of child.snapshot.sensitiveRects) {
                const absX = Math.max(iframeRect.x, iframeRect.x + r.x);
                const absY = Math.max(iframeRect.y, iframeRect.y + r.y);
                const maxW = Math.max(
                  0,
                  iframeRect.x + iframeRect.width - absX,
                );
                const maxH = Math.max(
                  0,
                  iframeRect.y + iframeRect.height - absY,
                );
                const w = Math.min(r.width, maxW);
                const h = Math.min(r.height, maxH);
                if (w > 0 && h > 0) {
                  collectedRects.push({
                    x: absX,
                    y: absY,
                    width: w,
                    height: h,
                  });
                }
              }
              continue;
            }
          }

          // Ambiguous or nested child iframe with sensitive fields: mask all
          // top-level iframe bounding boxes conservatively, or fail closed if none exist.
          if (topIframes.length === 0) {
            throw new Error(
              'Screenshot aborted: sensitive child frame could not be localized for masking.',
            );
          }
          for (let idx = 0; idx < topIframes.length; idx += 1) {
            const entry = topIframes[idx];
            if (entry && !maskedIframeIndices.has(idx)) {
              collectedRects.push(entry.rect);
              maskedIframeIndices.add(idx);
            }
          }
        }

        if (hasInaccessibleChildFrame) {
          if (topIframes.length === 0) {
            throw new Error(
              'Screenshot aborted: inaccessible child frame could not be localized for masking.',
            );
          }
          let maskedAnySpecific = false;
          for (let idx = 0; idx < topIframes.length; idx += 1) {
            const entry = topIframes[idx];
            if (entry && inaccessibleUrls.has(entry.url)) {
              if (!maskedIframeIndices.has(idx)) {
                collectedRects.push(entry.rect);
                maskedIframeIndices.add(idx);
              }
              maskedAnySpecific = true;
            }
          }
          if (!maskedAnySpecific) {
            for (let idx = 0; idx < topIframes.length; idx += 1) {
              const entry = topIframes[idx];
              if (entry && !maskedIframeIndices.has(idx)) {
                collectedRects.push(entry.rect);
                maskedIframeIndices.add(idx);
              }
            }
          }
        }

        sensitiveRects = collectedRects;
      }
    }

    return captureAndMaskScreenshot(
      tabId,
      {
        ...options,
        sensitiveRects: sensitiveRects ?? [],
        devicePixelRatio: devicePixelRatio ?? 1,
      },
      {
        afterCapture: async () => {
          await this.assertTabIsActiveInWindow(tabId);
        },
      },
    );
  }
}

export function createZeroCdpDriver(): BrowserDriver {
  return new ZeroCdpDriver();
}
