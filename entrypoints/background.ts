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

export default defineBackground(() => {
  registerBackgroundRpc();
});
