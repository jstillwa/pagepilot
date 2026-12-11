import { type Browser, browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import {
  handleControlRpc,
  handleToolRpc,
  isControlRpcEnvelope,
  isRpcEnvelope,
  SessionModeStore,
} from '../src/background/rpc';
import type { BrowserDriver, RpcResponse } from '../src/driver/types';
import { createZeroCdpDriver } from '../src/driver/zero-cdp-driver';
import {
  cleanupStaleManagedDnrRules,
  type DnrApiAdapter,
} from '../src/safety/dnr-policy';
import { VaultStore } from '../src/vault/vault-store';

function isTrustedExtensionSender(
  sender: Browser.runtime.MessageSender,
): boolean {
  if (sender.tab != null) return false;
  if (
    typeof browser.runtime.id !== 'string' ||
    browser.runtime.id.length === 0
  ) {
    return false;
  }
  if (sender.id !== browser.runtime.id) return false;
  const extBaseUrl = browser.runtime.getURL('');
  if (typeof sender.url !== 'string' || !sender.url.startsWith(extBaseUrl)) {
    return false;
  }
  return true;
}

export function registerBackgroundRpc(
  driver: BrowserDriver = createZeroCdpDriver(),
  sessionStore: SessionModeStore = new SessionModeStore(),
): () => void {
  const listener = (
    message: unknown,
    sender: Browser.runtime.MessageSender,
    sendResponse: (response?: RpcResponse) => void,
  ): boolean | undefined => {
    const isControl = isControlRpcEnvelope(message);
    const isTool = !isControl && isRpcEnvelope(message);
    if (!isControl && !isTool) {
      return undefined;
    }

    if (!isTrustedExtensionSender(sender)) {
      sendResponse({
        id: message.id,
        ok: false,
        error: {
          code: 'UNAUTHORIZED_SENDER',
          message:
            'RPC sender must be a trusted extension page (matching runtime id, extension URL, and no tab context).',
        },
      });
      return true;
    }

    if (isControl) {
      try {
        sendResponse(handleControlRpc(message, sessionStore));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sendResponse({
          id: message.id,
          ok: false,
          error: {
            code: 'DRIVER_ERROR',
            message: msg,
          },
        });
      }
      return true;
    }

    void handleToolRpc(message, driver, sessionStore)
      .then((res) => {
        sendResponse(res);
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        sendResponse({
          id: message.id,
          ok: false,
          error: {
            code: 'DRIVER_ERROR',
            message: msg,
          },
        });
      });

    return true;
  };

  browser.runtime.onMessage.addListener(listener);
  return () => {
    browser.runtime.onMessage.removeListener(listener);
  };
}

export interface BackgroundStartupHandle {
  dispose: () => void;
  dnrCleanupPromise: Promise<number[]>;
}

interface FirefoxSidebarActionApi {
  toggle?: () => Promise<void>;
  open?: () => Promise<void>;
}

type BrowserWithSidebarAction = typeof browser & {
  sidebarAction?: FirefoxSidebarActionApi;
};

export function initializeBackground(options?: {
  driver?: BrowserDriver;
  sessionStore?: SessionModeStore;
  vaultStore?: VaultStore;
  dnr?: DnrApiAdapter;
}): BackgroundStartupHandle {
  const disposeRpc = registerBackgroundRpc(
    options?.driver,
    options?.sessionStore,
  );
  const vaultStore = options?.vaultStore ?? new VaultStore();
  const disposeAutoLock = vaultStore.registerAutoLockListener();

  if (typeof browser.sidePanel?.setPanelBehavior === 'function') {
    try {
      void Promise.resolve(
        browser.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }),
      ).catch(() => {});
    } catch {
      // Ignore environments where sidePanel.setPanelBehavior is stubbed/unavailable.
    }
  }

  const onActionClicked = (tab: Browser.tabs.Tab): void => {
    const sidebarAction = (browser as BrowserWithSidebarAction).sidebarAction;
    if (typeof sidebarAction?.toggle === 'function') {
      try {
        void Promise.resolve(sidebarAction.toggle()).catch(() => {
          try {
            void Promise.resolve(sidebarAction.open?.()).catch(() => {});
          } catch {
            // Ignore fallback open errors.
          }
        });
      } catch {
        try {
          void Promise.resolve(sidebarAction.open?.()).catch(() => {});
        } catch {
          // Ignore fallback open errors.
        }
      }
      return;
    }

    if (
      typeof browser.sidePanel?.open === 'function' &&
      tab?.windowId != null
    ) {
      try {
        void Promise.resolve(
          browser.sidePanel.open({ windowId: tab.windowId }),
        ).catch(() => {});
      } catch {
        // Ignore environments where sidePanel.open is stubbed/unavailable.
      }
    }
  };

  browser.action?.onClicked?.addListener(onActionClicked);

  const canRunDnrCleanup =
    options?.dnr !== undefined ||
    (typeof browser.declarativeNetRequest?.getSessionRules === 'function' &&
      typeof browser.declarativeNetRequest?.updateSessionRules === 'function');

  const dnrCleanupPromise = canRunDnrCleanup
    ? cleanupStaleManagedDnrRules(
        options?.dnr ? { dnr: options.dnr } : undefined,
      ).catch(() => [])
    : Promise.resolve([]);

  return {
    dispose: () => {
      disposeRpc();
      disposeAutoLock();
      browser.action?.onClicked?.removeListener(onActionClicked);
    },
    dnrCleanupPromise,
  };
}

export default defineBackground(() => {
  initializeBackground();
});
