import { type Browser, browser } from 'wxt/browser';
import {
  handleControlRpc,
  handleToolRpc,
  isControlRpcEnvelope,
  isRpcEnvelope,
  SessionModeStore,
} from '../src/background/rpc';
import type { BrowserDriver, RpcResponse } from '../src/driver/types';
import { createZeroCdpDriver } from '../src/driver/zero-cdp-driver';
import { cleanupStaleManagedDnrRules } from '../src/safety/dnr-policy';
import { getErrorMessage } from '../src/shared/errors';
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

function sendDriverError(
  id: string,
  err: unknown,
  sendResponse: (response?: RpcResponse) => void,
): void {
  sendResponse({
    id,
    ok: false,
    error: {
      code: 'DRIVER_ERROR',
      message: getErrorMessage(err, 0),
    },
  });
}

function ignorePanelError(action: (() => unknown) | undefined): Promise<void> {
  if (typeof action !== 'function') return Promise.resolve();
  try {
    return Promise.resolve(action()).then(
      () => undefined,
      () => undefined,
    );
  } catch {
    return Promise.resolve();
  }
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

    const pending = isControl
      ? handleControlRpc(message, sessionStore, driver)
      : handleToolRpc(message, driver, sessionStore);

    void pending.then(sendResponse, (err) => {
      sendDriverError(message.id, err, sendResponse);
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

export function initializeBackground(): BackgroundStartupHandle {
  const disposeRpc = registerBackgroundRpc();
  const vaultStore = new VaultStore();
  const disposeAutoLock = vaultStore.registerAutoLockListener();

  void ignorePanelError(() =>
    browser.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }),
  );

  const onActionClicked = (tab: Browser.tabs.Tab): void => {
    const sidebarAction = (browser as BrowserWithSidebarAction).sidebarAction;
    if (typeof sidebarAction?.toggle === 'function') {
      try {
        void Promise.resolve(sidebarAction.toggle()).catch(() => {
          void ignorePanelError(() => sidebarAction.open?.());
        });
      } catch {
        void ignorePanelError(() => sidebarAction.open?.());
      }
      return;
    }

    if (
      typeof browser.sidePanel?.open === 'function' &&
      tab?.windowId != null
    ) {
      void ignorePanelError(() =>
        browser.sidePanel.open({ windowId: tab.windowId }),
      );
    }
  };

  browser.action?.onClicked?.addListener(onActionClicked);

  const canRunDnrCleanup =
    typeof browser.declarativeNetRequest?.getSessionRules === 'function' &&
    typeof browser.declarativeNetRequest?.updateSessionRules === 'function';

  const dnrCleanupPromise = canRunDnrCleanup
    ? cleanupStaleManagedDnrRules().catch(() => [])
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
