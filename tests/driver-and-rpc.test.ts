import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { registerBackgroundRpc } from '../entrypoints/background';
import { handleToolRpc, RPC_CHANNEL } from '../src/background/rpc';
import {
  captureAndMaskScreenshot,
  type OffscreenCanvasLike,
  processScreenshotDataUrl,
} from '../src/driver/screenshot';
import {
  type BrowserDriver,
  MUTATING_TOOLS,
  type RpcResponse,
} from '../src/driver/types';
import {
  RestrictedSurfaceError,
  ZeroCdpDriver,
} from '../src/driver/zero-cdp-driver';

describe('Screenshot helper (src/driver/screenshot.ts)', () => {
  it('downscales oversized images to max 1280px, computes inverseScale, and paints opaque sensitive rects', async () => {
    const fillRectCalls: Array<{
      x: number;
      y: number;
      w: number;
      h: number;
      fillStyle: string;
    }> = [];
    const drawImageCalls: Array<{ dw: number; dh: number }> = [];

    const mockCanvas = (w: number, h: number): OffscreenCanvasLike => {
      let currentFill = '';
      return {
        width: w,
        height: h,
        getContext: () => ({
          drawImage: (_img, _dx, _dy, dw, dh) => {
            drawImageCalls.push({ dw, dh });
          },
          get fillStyle() {
            return currentFill;
          },
          set fillStyle(val: string) {
            currentFill = val;
          },
          fillRect: (x, y, rw, rh) => {
            fillRectCalls.push({
              x,
              y,
              w: rw,
              h: rh,
              fillStyle: currentFill,
            });
          },
        }),
        convertToBlob: async () =>
          new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' }),
      };
    };

    const result = await processScreenshotDataUrl(
      `data:image/png;base64,${btoa('fake-png')}`,
      {
        maxDimension: 1280,
        devicePixelRatio: 2,
        sensitiveRects: [{ x: 100, y: 50, width: 200, height: 40 }],
      },
      {
        decodeBitmap: async () =>
          ({
            width: 2560,
            height: 1440,
            close: vi.fn(),
          }) as unknown as ImageBitmap,
        createCanvas: mockCanvas,
      },
    );

    expect(result.originalWidth).toBe(2560);
    expect(result.originalHeight).toBe(1440);
    expect(result.width).toBe(1280);
    expect(result.height).toBe(720);
    expect(result.scale).toBe(0.5);
    expect(result.inverseScale).toBe(2);
    expect(result.maskedRectCount).toBe(1);
    expect(drawImageCalls).toEqual([{ dw: 1280, dh: 720 }]);

    // DPR=2 * scale=0.5 => 1:1 CSS px, plus 2px safety padding around rect
    expect(fillRectCalls).toEqual([
      {
        x: 98,
        y: 48,
        w: 204,
        h: 44,
        fillStyle: '#111827',
      },
    ]);
  });

  it('captures visible tab via tabs.captureVisibleTab and masks output', async () => {
    const captureTab = vi.fn(
      async () => `data:image/png;base64,${btoa('tab-img')}`,
    );
    const res = await captureAndMaskScreenshot(
      12,
      { maxDimension: 1280 },
      {
        getTab: async () => ({ windowId: 5 }),
        captureTab,
        decodeBitmap: async () =>
          ({
            width: 1000,
            height: 800,
            close: vi.fn(),
          }) as unknown as ImageBitmap,
        createCanvas: (w, h) => ({
          width: w,
          height: h,
          getContext: () => ({
            drawImage: vi.fn(),
            fillStyle: '',
            fillRect: vi.fn(),
          }),
          convertToBlob: async () =>
            new Blob([new Uint8Array([9, 8])], { type: 'image/png' }),
        }),
      },
    );

    expect(captureTab).toHaveBeenCalledWith(5, { format: 'png' });
    expect(res.scale).toBe(1);
    expect(res.inverseScale).toBe(1);
    expect(res.width).toBe(1000);
    expect(res.height).toBe(800);
  });
});

describe('ZeroCdpDriver & background RPC router (INV-001, INV-002, INV-003)', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.restoreAllMocks();
  });

  it('rejects privileged and store surfaces before script injection', async () => {
    const driver = new ZeroCdpDriver();
    vi.spyOn(fakeBrowser.tabs, 'get').mockImplementation((async () => ({
      id: 1,
      windowId: 1,
      url: 'chrome://settings',
      title: 'Settings',
      active: true,
      incognito: false,
      index: 0,
      highlighted: true,
      pinned: false,
    })) as unknown as typeof fakeBrowser.tabs.get);

    await expect(driver.readPage(1)).rejects.toBeInstanceOf(
      RestrictedSurfaceError,
    );
    await expect(
      driver.navigate({ tabId: 1, url: 'javascript:alert(1)' }),
    ).rejects.toBeInstanceOf(RestrictedSurfaceError);
    await expect(
      driver.navigate({ tabId: 1, url: 'https://addons.mozilla.org/en-US/' }),
    ).rejects.toBeInstanceOf(RestrictedSurfaceError);
  });

  it('allows navigate() away from about:blank and newtab start pages to valid https URLs', async () => {
    const driver = new ZeroCdpDriver();
    let currentUrl = 'about:blank';
    let currentTitle = '';

    vi.spyOn(fakeBrowser.tabs, 'get').mockImplementation((async () => ({
      id: 42,
      windowId: 1,
      url: currentUrl,
      title: currentTitle,
      active: true,
      incognito: false,
      index: 0,
      highlighted: true,
      pinned: false,
    })) as unknown as typeof fakeBrowser.tabs.get);

    vi.spyOn(fakeBrowser.tabs, 'update').mockImplementation((async (
      _tabId: number,
      props: { url?: string },
    ) => {
      currentUrl = props.url ?? currentUrl;
      currentTitle = 'Example Domain';
      setTimeout(() => {
        void fakeBrowser.webNavigation.onCompleted.trigger({
          tabId: 42,
          frameId: 0,
          url: currentUrl,
          timeStamp: Date.now(),
          processId: 1,
          documentId: 'doc-1',
          documentLifecycle: 'active',
          frameType: 'outermost_frame',
          parentFrameId: -1,
        });
      }, 0);
      return {
        id: 42,
        windowId: 1,
        url: currentUrl,
        title: currentTitle,
        active: true,
        incognito: false,
        index: 0,
        highlighted: true,
        pinned: false,
      };
    }) as unknown as typeof fakeBrowser.tabs.update);

    const res = await driver.navigate({
      tabId: 42,
      url: 'https://example.com',
    });
    expect(res).toEqual({
      url: 'https://example.com',
      title: 'Example Domain',
    });
  });

  it('stitches multi-frame snapshots, skips <10x10 and permission-denied child frames, and routes actions by frameId', async () => {
    const driver = new ZeroCdpDriver();
    vi.spyOn(fakeBrowser.tabs, 'get').mockImplementation((async () => ({
      id: 10,
      windowId: 2,
      url: 'https://app.example.com/dashboard',
      title: 'Dashboard',
      active: true,
      incognito: false,
      index: 0,
      highlighted: true,
      pinned: false,
    })) as unknown as typeof fakeBrowser.tabs.get);

    vi.spyOn(fakeBrowser.webNavigation, 'getAllFrames').mockImplementation(
      (async () => [
        {
          frameId: 0,
          parentFrameId: -1,
          url: 'https://app.example.com/dashboard',
          errorOccurred: false,
          processId: 1,
          tabId: 10,
        },
        {
          frameId: 3,
          parentFrameId: 0,
          url: 'https://tracker.example.net/pixel',
          errorOccurred: false,
          processId: 1,
          tabId: 10,
        },
        {
          frameId: 4,
          parentFrameId: 0,
          url: 'https://cross-origin.example.org/widget',
          errorOccurred: false,
          processId: 1,
          tabId: 10,
        },
        {
          frameId: 5,
          parentFrameId: 0,
          url: 'https://sub.example.com/form',
          errorOccurred: false,
          processId: 1,
          tabId: 10,
        },
      ]) as unknown as typeof fakeBrowser.webNavigation.getAllFrames,
    );

    const executeMock = vi
      .spyOn(fakeBrowser.scripting, 'executeScript')
      .mockImplementation(async (injection) => {
        if (injection.world === 'MAIN') {
          return [{ result: [] }] as never;
        }
        const frameId = injection.target.frameIds?.[0] ?? 0;
        if (frameId === 3) {
          return [
            {
              result: {
                skipped: true,
                frameId: 3,
                parentFrameId: 0,
                url: 'https://tracker.example.net/pixel',
                reason: 'tracking-size',
              },
            },
          ] as never;
        }
        if (frameId === 4) {
          throw new Error(
            'Cannot access contents of url: missing host permission',
          );
        }
        if (frameId === 5 && injection.func?.name === 'actuateInFrame') {
          return [
            {
              result: {
                dispatched: true,
                effect: 'changed',
                postcondition: 'met',
                ref: 'f5_e1',
                action: 'click',
              },
            },
          ] as never;
        }
        return [
          {
            result: {
              skipped: false,
              frameId,
              parentFrameId: frameId === 0 ? -1 : 0,
              url:
                frameId === 0
                  ? 'https://app.example.com/dashboard'
                  : 'https://sub.example.com/form',
              title: 'Frame',
              origin: 'https://app.example.com',
              viewport: {
                width: 1280,
                height: 800,
                scrollX: 0,
                scrollY: 0,
                devicePixelRatio: 1,
              },
              elements: [
                {
                  ref: `f${frameId}_e1`,
                  frameId,
                  tag: 'button',
                  role: 'button',
                  name: frameId === 0 ? 'Top Action' : 'Subframe Action',
                  rect: { x: 0, y: 0, width: 100, height: 32 },
                  recordFingerprint: 'abcd1234',
                },
              ],
              tree: { role: 'WebArea', children: [] },
              sensitiveRects: [],
              scrollContainers: [],
              fileInputs: [],
              skippedHiddenCount: 0,
            },
          },
        ] as never;
      });

    const snap = await driver.readPage(10);
    expect(snap.frames).toHaveLength(2);
    expect(snap.elements.map((e) => e.ref)).toEqual(['f0_e1', 'f5_e1']);
    expect(snap.skippedFrames).toEqual([
      {
        frameId: 3,
        url: 'https://tracker.example.net/pixel',
        reason: 'tracking-size',
      },
      {
        frameId: 4,
        url: 'https://cross-origin.example.org/widget',
        reason: 'permission-denied',
        detail: 'Cannot access contents of url: missing host permission',
      },
    ]);

    const receipt = await driver.actuate(10, { kind: 'click', ref: 'f5_e1' });
    expect(receipt.postcondition).toBe('met');
    const actuateCall = executeMock.mock.calls.find(
      (c) => c[0].func?.name === 'actuateInFrame',
    );
    expect(actuateCall?.[0].target.frameIds).toEqual([5]);

    const listResult = await driver.manageTabs({ action: 'list' });
    expect(listResult.tabs?.map((t) => t.tabId)).toEqual([10]);

    await driver.detachTab(10);
    expect(driver.getAttachedTabs().size).toBe(0);
  });

  it('enforces INV-002 and INV-003: rejects unknown tools and ALL mutating tools in read mode via fakeBrowser RPC', async () => {
    const stubDriver: BrowserDriver = {
      name: 'stub',
      attachTab: vi.fn(async () => {}),
      detachTab: vi.fn(async () => {}),
      getAttachedTabs: () => new Set<number>(),
      readPage: vi.fn(async (tabId) => ({
        tabId,
        url: 'https://example.com',
        title: 'Example',
        timestamp: 1,
        frames: [],
        elements: [],
        sensitiveRects: [],
        skippedFrames: [],
        dialogEvents: [],
      })),
      actuate: vi.fn(async (_tabId, cmd) => ({
        dispatched: true,
        effect: 'changed' as const,
        postcondition: 'met' as const,
        ref: 'ref' in cmd && cmd.ref ? cmd.ref : 'document',
        action: cmd.kind,
      })),
      navigate: vi.fn(async ({ url }) => ({ url, title: 'Navigated' })),
      manageTabs: vi.fn(async () => ({ tabs: [] })),
      captureView: vi.fn(async () => ({
        dataUrl: 'data:image/png;base64,AA==',
        mimeType: 'image/png' as const,
        originalWidth: 100,
        originalHeight: 100,
        width: 100,
        height: 100,
        scale: 1,
        inverseScale: 1,
        maskedRectCount: 0,
      })),
      readDialogEvents: vi.fn(async () => []),
    };

    const unregister = registerBackgroundRpc(stubDriver);
    try {
      // Every mutating tool MUST be rejected in read mode before touching driver
      for (const tool of MUTATING_TOOLS) {
        const res = (await fakeBrowser.runtime.sendMessage({
          channel: RPC_CHANNEL,
          id: `req-${tool}`,
          sessionId: 'sess-1',
          mode: 'read',
          tool,
          tabId: 1,
          payload: {
            ref: 'f0_e1',
            text: 'x',
            url: 'https://example.com',
            action: 'create',
          },
        })) as RpcResponse;

        expect(res).toEqual({
          id: `req-${tool}`,
          ok: false,
          error: {
            code: 'READ_MODE_FORBIDDEN',
            message: expect.stringContaining('INV-003'),
          },
        });
      }
      expect(stubDriver.actuate).not.toHaveBeenCalled();
      expect(stubDriver.navigate).not.toHaveBeenCalled();
      expect(stubDriver.manageTabs).not.toHaveBeenCalled();

      // Unknown tool rejected (INV-002)
      const unknownRes = (await fakeBrowser.runtime.sendMessage({
        channel: RPC_CHANNEL,
        id: 'req-unknown',
        sessionId: 'sess-1',
        mode: 'act',
        tool: 'eval_arbitrary_js',
        tabId: 1,
        payload: {},
      })) as RpcResponse;
      expect(unknownRes.ok).toBe(false);
      if (!unknownRes.ok) {
        expect(unknownRes.error.code).toBe('UNKNOWN_TOOL');
      }

      // Read-only tools succeed in read mode
      const readRes = (await fakeBrowser.runtime.sendMessage({
        channel: RPC_CHANNEL,
        id: 'req-read',
        sessionId: 'sess-1',
        mode: 'read',
        tool: 'read_page',
        tabId: 1,
        payload: {},
      })) as RpcResponse;
      expect(readRes.ok).toBe(true);
      expect(stubDriver.readPage).toHaveBeenCalledWith(1, {});

      const scrollRes = (await fakeBrowser.runtime.sendMessage({
        channel: RPC_CHANNEL,
        id: 'req-scroll',
        sessionId: 'sess-1',
        mode: 'read',
        tool: 'scroll',
        tabId: 1,
        payload: { direction: 'down', amount: 300 },
      })) as RpcResponse;
      expect(scrollRes.ok).toBe(true);

      // Mutating tool succeeds in act mode
      const clickRes = (await fakeBrowser.runtime.sendMessage({
        channel: RPC_CHANNEL,
        id: 'req-click',
        sessionId: 'sess-1',
        mode: 'act',
        tool: 'click',
        tabId: 1,
        payload: { ref: 'f0_e1' },
      })) as RpcResponse;
      expect(clickRes.ok).toBe(true);

      // Invalid payload rejected
      const badClick = await handleToolRpc(
        {
          id: 'req-bad',
          mode: 'act',
          tool: 'click',
          tabId: 1,
          payload: { ref: 'not-a-frame-ref' },
        },
        stubDriver,
      );
      expect(badClick.ok).toBe(false);
      if (!badClick.ok) {
        expect(badClick.error.code).toBe('INVALID_PAYLOAD');
      }

      // Content script sender (sender.tab != null) rejected
      const tabSenderRes = await new Promise<RpcResponse>((resolve) => {
        void fakeBrowser.runtime.onMessage.trigger(
          {
            channel: RPC_CHANNEL,
            id: 'req-tab-sender',
            sessionId: 'sess-1',
            mode: 'read',
            tool: 'read_page',
            tabId: 1,
            payload: {},
          },
          {
            tab: {
              id: 1,
              index: 0,
              highlighted: false,
              active: true,
              pinned: false,
              incognito: false,
              windowId: 1,
              frozen: false,
              selected: true,
              discarded: false,
              autoDiscardable: true,
              groupId: -1,
              lastAccessed: 0,
            },
          },
          resolve,
        );
      });
      expect(tabSenderRes.ok).toBe(false);
      if (!tabSenderRes.ok) {
        expect(tabSenderRes.error.code).toBe('UNAUTHORIZED_SENDER');
      }
    } finally {
      unregister();
    }
  });
});
