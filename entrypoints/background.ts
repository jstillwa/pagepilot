import { type Browser, browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import { handleToolRpc, isRpcEnvelope } from '../src/background/rpc';
import type { BrowserDriver, RpcResponse } from '../src/driver/types';
import { createZeroCdpDriver } from '../src/driver/zero-cdp-driver';

export function registerBackgroundRpc(
  driver: BrowserDriver = createZeroCdpDriver(),
): () => void {
  const listener = (
    message: unknown,
    sender: Browser.runtime.MessageSender,
    sendResponse: (response?: RpcResponse) => void,
  ): boolean | undefined => {
    if (!isRpcEnvelope(message)) {
      return undefined;
    }

    // Reject RPC messages originating from content scripts / page tabs or foreign extensions.
    if (sender.tab != null) {
      sendResponse({
        id: message.id,
        ok: false,
        error: {
          code: 'UNAUTHORIZED_SENDER',
          message: 'Tool RPC cannot be invoked from a content script or tab.',
        },
      });
      return true;
    }

    if (
      typeof sender.id === 'string' &&
      typeof browser.runtime.id === 'string' &&
      sender.id !== browser.runtime.id
    ) {
      sendResponse({
        id: message.id,
        ok: false,
        error: {
          code: 'UNAUTHORIZED_SENDER',
          message: 'Tool RPC sender extension ID mismatch.',
        },
      });
      return true;
    }

    void handleToolRpc(message, driver)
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
