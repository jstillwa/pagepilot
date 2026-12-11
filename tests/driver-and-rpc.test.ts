import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { registerBackgroundRpc } from '../entrypoints/background';
import {
  CONTROL_RPC_CHANNEL,
  handleControlRpc,
  handleToolRpc,
  RPC_CHANNEL,
  SessionModeStore,
} from '../src/background/rpc';
import {
  captureAndMaskScreenshot,
  type OffscreenCanvasLike,
  processScreenshotDataUrl,
} from '../src/driver/screenshot';
import { parseToolPayload } from '../src/driver/tool-contract';
import {
  type BrowserDriver,
  COMPILED_TOOLS,
  MUTATING_TOOLS,
  READ_ONLY_TOOLS,
  type RpcResponse,
} from '../src/driver/types';
import {
  DriverPermissionError,
  RestrictedSurfaceError,
  TabNotActiveError,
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
        if (frameId === 4) {
          throw new Error(
            'Cannot access contents of url: missing host permission',
          );
        }
        if ('files' in injection && injection.files) {
          return [{ result: undefined }] as never;
        }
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
        if (
          frameId === 5 &&
          injection.func?.name === 'dispatchPageEngine' &&
          'args' in injection &&
          injection.args?.[0] === 'actuate'
        ) {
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
      (c) =>
        c[0].func?.name === 'dispatchPageEngine' &&
        'args' in c[0] &&
        c[0].args?.[0] === 'actuate',
    );
    expect(actuateCall?.[0].target.frameIds).toEqual([5]);

    const listResult = await driver.manageTabs({ action: 'list' });
    expect(listResult.tabs?.map((t) => t.tabId)).toEqual([10]);

    await driver.detachTab(10);
    expect(driver.getAttachedTabs().size).toBe(0);
  });

  it('captureView verifies active tab before & after captureVisibleTab and fails closed on pre-scan error', async () => {
    const driver = new ZeroCdpDriver();

    // 1. Inactive tab rejected before captureVisibleTab
    vi.spyOn(fakeBrowser.tabs, 'get').mockImplementation((async () => ({
      id: 10,
      windowId: 5,
      url: 'https://app.example.com',
      title: 'App',
      active: false,
      incognito: false,
      index: 0,
      highlighted: false,
      pinned: false,
    })) as unknown as typeof fakeBrowser.tabs.get);

    const captureSpy = vi.spyOn(fakeBrowser.tabs, 'captureVisibleTab');
    await expect(driver.captureView(10)).rejects.toBeInstanceOf(
      TabNotActiveError,
    );
    expect(captureSpy).not.toHaveBeenCalled();

    // 2. Window active tab mismatch via tabs.query rejected
    vi.spyOn(fakeBrowser.tabs, 'get').mockImplementation((async () => ({
      id: 10,
      windowId: 5,
      url: 'https://app.example.com',
      title: 'App',
      active: true,
      incognito: false,
      index: 0,
      highlighted: true,
      pinned: false,
    })) as unknown as typeof fakeBrowser.tabs.get);
    vi.spyOn(fakeBrowser.tabs, 'query').mockImplementation((async () => [
      {
        id: 99,
        windowId: 5,
        url: 'https://other.example.com',
        title: 'Other',
        active: true,
        incognito: false,
        index: 1,
        highlighted: true,
        pinned: false,
      },
    ]) as unknown as typeof fakeBrowser.tabs.query);

    await expect(driver.captureView(10)).rejects.toBeInstanceOf(
      TabNotActiveError,
    );
    expect(captureSpy).not.toHaveBeenCalled();

    // 3. Top-frame pre-scan failure fails closed (never returns unmasked screenshot)
    vi.spyOn(fakeBrowser.tabs, 'query').mockImplementation((async () => [
      {
        id: 10,
        windowId: 5,
        url: 'https://app.example.com',
        title: 'App',
        active: true,
        incognito: false,
        index: 0,
        highlighted: true,
        pinned: false,
      },
    ]) as unknown as typeof fakeBrowser.tabs.query);
    vi.spyOn(fakeBrowser.webNavigation, 'getAllFrames').mockImplementation(
      (async () => [
        {
          frameId: 0,
          parentFrameId: -1,
          url: 'https://app.example.com',
          errorOccurred: false,
          processId: 1,
          tabId: 10,
        },
      ]) as unknown as typeof fakeBrowser.webNavigation.getAllFrames,
    );
    vi.spyOn(fakeBrowser.scripting, 'executeScript').mockImplementation(
      async (injection) => {
        if (injection.world === 'MAIN')
          return [{ result: { installed: true } }] as never;
        throw new Error('Cannot access page DOM');
      },
    );

    await expect(driver.captureView(10)).rejects.toThrow(
      /Screenshot aborted|Cannot access page DOM/,
    );
    expect(captureSpy).not.toHaveBeenCalled();

    // 4. webNavigation.getAllFrames failure fails closed (screenshot-mask-incomplete)
    vi.spyOn(fakeBrowser.webNavigation, 'getAllFrames').mockImplementation(
      (async () => {
        throw new Error('getAllFrames unavailable');
      }) as unknown as typeof fakeBrowser.webNavigation.getAllFrames,
    );
    vi.spyOn(fakeBrowser.scripting, 'executeScript').mockImplementation(
      async (injection) => {
        if (injection.world === 'MAIN')
          return [{ result: { installed: true } }] as never;
        if ('files' in injection && injection.files) {
          return [{ result: undefined }] as never;
        }
        return [
          {
            result: {
              skipped: false,
              frameId: 0,
              parentFrameId: -1,
              url: 'https://app.example.com',
              title: 'App',
              origin: 'https://app.example.com',
              viewport: {
                width: 1280,
                height: 800,
                scrollX: 0,
                scrollY: 0,
                devicePixelRatio: 1,
              },
              elements: [],
              tree: { role: 'WebArea', children: [] },
              sensitiveRects: [],
              iframeRects: [
                {
                  url: 'https://pay.example/card',
                  rect: { x: 100, y: 200, width: 400, height: 300 },
                },
              ],
              scrollContainers: [],
              fileInputs: [],
              skippedHiddenCount: 0,
            },
          },
        ] as never;
      },
    );

    await expect(driver.captureView(10)).rejects.toThrow(
      /screenshot-mask-incomplete/,
    );
    expect(captureSpy).not.toHaveBeenCalled();
  });

  it('captureView masks inaccessible cross-origin iframes and aborts on mid-capture tab switch', async () => {
    const driver = new ZeroCdpDriver();
    let isTabActive = true;

    vi.spyOn(fakeBrowser.tabs, 'get').mockImplementation((async () => ({
      id: 10,
      windowId: 5,
      url: 'https://app.example.com',
      title: 'App',
      active: isTabActive,
      incognito: false,
      index: 0,
      highlighted: isTabActive,
      pinned: false,
    })) as unknown as typeof fakeBrowser.tabs.get);

    vi.spyOn(fakeBrowser.tabs, 'query').mockImplementation((async () => [
      {
        id: isTabActive ? 10 : 99,
        windowId: 5,
        url: 'https://app.example.com',
        title: 'App',
        active: true,
        incognito: false,
        index: 0,
        highlighted: true,
        pinned: false,
      },
    ]) as unknown as typeof fakeBrowser.tabs.query);

    vi.spyOn(fakeBrowser.webNavigation, 'getAllFrames').mockImplementation(
      (async () => [
        {
          frameId: 0,
          parentFrameId: -1,
          url: 'https://app.example.com',
          errorOccurred: false,
          processId: 1,
          tabId: 10,
        },
        {
          frameId: 2,
          parentFrameId: 0,
          url: 'https://pay.stripe.com/card',
          errorOccurred: false,
          processId: 1,
          tabId: 10,
        },
      ]) as unknown as typeof fakeBrowser.webNavigation.getAllFrames,
    );

    vi.spyOn(fakeBrowser.scripting, 'executeScript').mockImplementation(
      async (injection) => {
        if (injection.world === 'MAIN')
          return [{ result: { installed: true } }] as never;
        const frameId = injection.target.frameIds?.[0] ?? 0;
        if (frameId === 2) {
          throw new Error('Cannot access cross-origin frame');
        }
        if ('files' in injection && injection.files) {
          return [{ result: undefined }] as never;
        }
        return [
          {
            result: {
              skipped: false,
              frameId: 0,
              parentFrameId: -1,
              url: 'https://app.example.com',
              title: 'App',
              origin: 'https://app.example.com',
              viewport: {
                width: 1280,
                height: 800,
                scrollX: 0,
                scrollY: 0,
                devicePixelRatio: 1,
              },
              elements: [],
              tree: { role: 'WebArea', children: [] },
              sensitiveRects: [{ x: 10, y: 10, width: 100, height: 30 }],
              iframeRects: [
                {
                  url: 'https://pay.stripe.com/card',
                  rect: { x: 100, y: 200, width: 400, height: 300 },
                },
              ],
              scrollContainers: [],
              fileInputs: [],
              skippedHiddenCount: 0,
            },
          },
        ] as never;
      },
    );

    // Mock OffscreenCanvas & createImageBitmap so captureView runs end-to-end
    const fillRectCalls: Array<{ x: number; y: number; w: number; h: number }> =
      [];
    const prevOffscreen = globalThis.OffscreenCanvas;
    const prevCreateBitmap = globalThis.createImageBitmap;
    globalThis.createImageBitmap = (async () =>
      ({
        width: 1280,
        height: 800,
        close: vi.fn(),
      }) as unknown as ImageBitmap) as unknown as typeof createImageBitmap;
    globalThis.OffscreenCanvas = function (
      this: unknown,
      w: number,
      h: number,
    ) {
      return {
        width: w,
        height: h,
        getContext: () => ({
          drawImage: vi.fn(),
          fillStyle: '',
          fillRect: (x: number, y: number, rw: number, rh: number) => {
            fillRectCalls.push({ x, y, w: rw, h: rh });
          },
        }),
        convertToBlob: async () =>
          new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
      };
    } as unknown as typeof OffscreenCanvas;

    try {
      // Mid-capture tab switch: active before, switches during captureVisibleTab
      vi.spyOn(fakeBrowser.tabs, 'captureVisibleTab').mockImplementation(
        (async () => {
          isTabActive = false;
          return `data:image/png;base64,${btoa('pixels')}`;
        }) as unknown as typeof fakeBrowser.tabs.captureVisibleTab,
      );

      await expect(driver.captureView(10)).rejects.toBeInstanceOf(
        TabNotActiveError,
      );
      expect(fillRectCalls).toHaveLength(0);

      // Normal active capture masks BOTH top-frame secret AND inaccessible cross-origin iframe rect
      isTabActive = true;
      vi.spyOn(fakeBrowser.tabs, 'captureVisibleTab').mockImplementation(
        (async () =>
          `data:image/png;base64,${btoa('pixels')}`) as unknown as typeof fakeBrowser.tabs.captureVisibleTab,
      );
      const shot = await driver.captureView(10);
      expect(shot.maskedRectCount).toBe(2);
      expect(fillRectCalls).toEqual([
        { x: 8, y: 8, w: 104, h: 34 },
        { x: 98, y: 198, w: 404, h: 304 },
      ]);
    } finally {
      globalThis.OffscreenCanvas = prevOffscreen;
      globalThis.createImageBitmap = prevCreateBitmap;
    }
  });

  it('enforces INV-002, INV-003 authoritative session mode, and positive sender checks via fakeBrowser RPC', async () => {
    const stubDriver: BrowserDriver = {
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
    };

    const sendWithSender = (
      msg: unknown,
      sender: Parameters<typeof fakeBrowser.runtime.onMessage.trigger>[1],
    ) =>
      new Promise<RpcResponse>((resolve) => {
        void fakeBrowser.runtime.onMessage.trigger(msg, sender, resolve);
      });

    const trustedSender = {
      id: fakeBrowser.runtime.id,
      url: fakeBrowser.runtime.getURL('sidepanel.html'),
    };

    const sessionStore = new SessionModeStore();
    const unregister = registerBackgroundRpc(stubDriver, sessionStore);
    try {
      // 1. Forging mode:'act' on a session in default 'read' mode is REJECTED (INV-003)
      for (const tool of MUTATING_TOOLS) {
        const res = await sendWithSender(
          {
            channel: RPC_CHANNEL,
            id: `req-${tool}`,
            sessionId: 'sess-1',
            mode: 'act',
            tool,
            tabId: 1,
            payload: {
              ref: 'f0_e1',
              text: 'x',
              url: 'https://example.com',
              action: 'create',
            },
          },
          trustedSender,
        );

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

      // 2. Unknown tool rejected (INV-002)
      const unknownRes = await sendWithSender(
        {
          channel: RPC_CHANNEL,
          id: 'req-unknown',
          sessionId: 'sess-1',
          tool: 'eval_arbitrary_js',
          tabId: 1,
          payload: {},
        },
        trustedSender,
      );
      expect(unknownRes.ok).toBe(false);
      if (!unknownRes.ok) {
        expect(unknownRes.error.code).toBe('UNKNOWN_TOOL');
      }

      // 3. Read-only tools succeed in default read mode
      const readRes = await sendWithSender(
        {
          channel: RPC_CHANNEL,
          id: 'req-read',
          sessionId: 'sess-1',
          tool: 'read_page',
          tabId: 1,
          payload: {},
        },
        trustedSender,
      );
      expect(readRes.ok).toBe(true);
      expect(stubDriver.readPage).toHaveBeenCalledWith(1, {});

      const scrollRes = await sendWithSender(
        {
          channel: RPC_CHANNEL,
          id: 'req-scroll',
          sessionId: 'sess-1',
          tool: 'scroll',
          tabId: 1,
          payload: { direction: 'down', amount: 300 },
        },
        trustedSender,
      );
      expect(scrollRes.ok).toBe(true);

      // 4. Transition ONLY sess-1 to 'act' via explicit control RPC
      const setModeRes = await sendWithSender(
        {
          channel: CONTROL_RPC_CHANNEL,
          id: 'ctrl-1',
          action: 'set_session_mode',
          sessionId: 'sess-1',
          mode: 'act',
        },
        trustedSender,
      );
      expect(setModeRes).toEqual({
        id: 'ctrl-1',
        ok: true,
        result: { sessionId: 'sess-1', mode: 'act' },
      });

      // Mutating tool now succeeds for sess-1
      const clickRes = await sendWithSender(
        {
          channel: RPC_CHANNEL,
          id: 'req-click',
          sessionId: 'sess-1',
          tool: 'click',
          tabId: 1,
          payload: { ref: 'f0_e1' },
        },
        trustedSender,
      );
      expect(clickRes.ok).toBe(true);

      // Separate sessionId remains locked in 'read' mode
      const otherSessClick = await sendWithSender(
        {
          channel: RPC_CHANNEL,
          id: 'req-other-sess',
          sessionId: 'sess-other',
          mode: 'act',
          tool: 'click',
          tabId: 1,
          payload: { ref: 'f0_e1' },
        },
        trustedSender,
      );
      expect(otherSessClick.ok).toBe(false);
      if (!otherSessClick.ok) {
        expect(otherSessClick.error.code).toBe('READ_MODE_FORBIDDEN');
      }

      // Invalid payload rejected
      const badClick = await handleToolRpc(
        {
          id: 'req-bad',
          sessionId: 'sess-1',
          tool: 'click',
          tabId: 1,
          payload: { ref: 'not-a-frame-ref' },
        },
        stubDriver,
        sessionStore,
      );
      expect(badClick.ok).toBe(false);
      if (!badClick.ok) {
        expect(badClick.error.code).toBe('INVALID_PAYLOAD');
      }

      // 5. Positive sender checks: reject evil URL without tab, empty sender, tab sender, foreign extension id
      const evilSenderRes = await sendWithSender(
        {
          channel: CONTROL_RPC_CHANNEL,
          id: 'req-evil-sender',
          action: 'set_session_mode',
          sessionId: 'sess-other',
          mode: 'act',
        },
        { url: 'https://evil.example', tab: undefined, id: undefined },
      );
      expect(evilSenderRes.ok).toBe(false);
      if (!evilSenderRes.ok) {
        expect(evilSenderRes.error.code).toBe('UNAUTHORIZED_SENDER');
      }
      expect(await sessionStore.getMode('sess-other')).toBe('read');

      // fakeBrowser.runtime.sendMessage passes empty {} sender -> rejected by positive check
      const emptySenderRes = (await fakeBrowser.runtime.sendMessage({
        channel: RPC_CHANNEL,
        id: 'req-empty-sender',
        sessionId: 'sess-1',
        tool: 'read_page',
        tabId: 1,
        payload: {},
      })) as RpcResponse;
      expect(emptySenderRes.ok).toBe(false);
      if (!emptySenderRes.ok) {
        expect(emptySenderRes.error.code).toBe('UNAUTHORIZED_SENDER');
      }

      // Content script sender (sender.tab != null) rejected
      const tabSenderRes = await sendWithSender(
        {
          channel: RPC_CHANNEL,
          id: 'req-tab-sender',
          sessionId: 'sess-1',
          tool: 'read_page',
          tabId: 1,
          payload: {},
        },
        {
          id: fakeBrowser.runtime.id,
          url: fakeBrowser.runtime.getURL('sidepanel.html'),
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
      );
      expect(tabSenderRes.ok).toBe(false);
      if (!tabSenderRes.ok) {
        expect(tabSenderRes.error.code).toBe('UNAUTHORIZED_SENDER');
      }

      // Error mapping check for DriverPermissionError
      expect(new DriverPermissionError('denied').code).toBe(
        'PERMISSION_DENIED',
      );
    } finally {
      unregister();
    }
  });

  it('rejects obfuscated IPs, userinfo URLs, metadata hosts, and case-variant browser stores via url-kernel', async () => {
    const driver = new ZeroCdpDriver();
    await expect(
      driver.navigate({ tabId: 1, url: 'http://0x7f000001/' }),
    ).rejects.toBeInstanceOf(RestrictedSurfaceError);
    await expect(
      driver.navigate({ tabId: 1, url: 'https://user:pass@example.com/' }),
    ).rejects.toBeInstanceOf(RestrictedSurfaceError);
    await expect(
      driver.navigate({
        tabId: 1,
        url: 'http://169.254.169.254/latest/meta-data/',
      }),
    ).rejects.toBeInstanceOf(RestrictedSurfaceError);
    await expect(
      driver.navigate({
        tabId: 1,
        url: 'https://chrome.google.com/WebStore/detail/abc',
      }),
    ).rejects.toBeInstanceOf(RestrictedSurfaceError);
  });

  it('injects /page-engine.js once per cold frame in ISOLATED world, skips re-injection when warm, and self-heals on __byokCold', async () => {
    const driver = new ZeroCdpDriver();
    vi.spyOn(fakeBrowser.tabs, 'get').mockImplementation((async () => ({
      id: 21,
      windowId: 1,
      url: 'https://example.com',
      title: 'Example',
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
          url: 'https://example.com',
          errorOccurred: false,
          processId: 1,
          tabId: 21,
        },
      ]) as unknown as typeof fakeBrowser.webNavigation.getAllFrames,
    );

    let simulateColdReload = false;
    const executeMock = vi
      .spyOn(fakeBrowser.scripting, 'executeScript')
      .mockImplementation(async (injection) => {
        if (injection.world === 'MAIN') {
          return [{ result: [] }] as never;
        }
        if ('files' in injection && injection.files) {
          simulateColdReload = false;
          return [{ result: undefined }] as never;
        }
        if (simulateColdReload) {
          return [{ result: { __byokCold: true } }] as never;
        }
        const op = 'args' in injection ? injection.args?.[0] : undefined;
        if (op === 'actuate') {
          return [
            {
              result: {
                dispatched: true,
                effect: 'changed',
                postcondition: 'met',
                ref: 'f0_e1',
                action: 'click',
              },
            },
          ] as never;
        }
        return [
          {
            result: {
              skipped: false,
              frameId: 0,
              parentFrameId: -1,
              url: 'https://example.com',
              title: 'Example',
              origin: 'https://example.com',
              viewport: {
                width: 1280,
                height: 800,
                scrollX: 0,
                scrollY: 0,
                devicePixelRatio: 1,
              },
              elements: [],
              tree: { role: 'WebArea' },
              sensitiveRects: [],
              iframeRects: [],
              scrollContainers: [],
              fileInputs: [],
              skippedHiddenCount: 0,
            },
          },
        ] as never;
      });

    await driver.readPage(21);
    const firstFileInjections = executeMock.mock.calls.filter(
      (c) => 'files' in c[0] && c[0].files,
    );
    expect(firstFileInjections).toHaveLength(1);
    expect(firstFileInjections[0]?.[0]).toMatchObject({
      world: 'ISOLATED',
      files: ['/page-engine.js'],
    });
    const firstDistillCall = executeMock.mock.calls.find(
      (c) => 'args' in c[0] && c[0].args?.[0] === 'distill',
    );
    expect(
      firstDistillCall && 'args' in firstDistillCall[0]
        ? firstDistillCall[0].args?.[1]
        : undefined,
    ).toMatchObject({
      includeTree: false,
    });

    // Warm frame: actuate does NOT re-inject /page-engine.js
    await driver.actuate(21, { kind: 'click', ref: 'f0_e1' });
    expect(
      executeMock.mock.calls.filter((c) => 'files' in c[0] && c[0].files),
    ).toHaveLength(1);

    // Simulated frame reload returning { __byokCold: true } triggers self-healing re-injection
    simulateColdReload = true;
    const receipt = await driver.actuate(21, { kind: 'click', ref: 'f0_e1' });
    expect(receipt.postcondition).toBe('met');
    expect(
      executeMock.mock.calls.filter((c) => 'files' in c[0] && c[0].files),
    ).toHaveLength(2);
  });

  it('falls back to frameIds:[0] when detachTab allFrames uninstall fails and cleans up navigate timer on error', async () => {
    const driver = new ZeroCdpDriver();
    vi.spyOn(fakeBrowser.tabs, 'get').mockImplementation((async () => ({
      id: 33,
      windowId: 1,
      url: 'https://example.com',
      title: 'Example',
      active: true,
      incognito: false,
      index: 0,
      highlighted: true,
      pinned: false,
    })) as unknown as typeof fakeBrowser.tabs.get);

    let failAllFrames = false;
    const executeMock = vi
      .spyOn(fakeBrowser.scripting, 'executeScript')
      .mockImplementation(async (injection) => {
        if (
          failAllFrames &&
          'allFrames' in injection.target &&
          injection.target.allFrames
        ) {
          throw new Error('Cross-origin subframe denied');
        }
        return [{ result: true }] as never;
      });

    await driver.attachTab(33);
    failAllFrames = true;
    await driver.detachTab(33);

    const frameZeroUninstall = executeMock.mock.calls.find(
      (c) =>
        c[0].world === 'MAIN' &&
        c[0].func?.name === 'uninstallDialogGuard' &&
        'frameIds' in c[0].target &&
        c[0].target.frameIds?.[0] === 0,
    );
    expect(frameZeroUninstall).toBeDefined();

    // Verify navigate() cleans up webNavigation/tabs listeners even when tabs.update throws
    const removeCompletedSpy = vi.spyOn(
      fakeBrowser.webNavigation.onCompleted,
      'removeListener',
    );
    vi.spyOn(fakeBrowser.tabs, 'update').mockRejectedValueOnce(
      new Error('Tab closed'),
    );
    await expect(
      driver.navigate({ tabId: 33, url: 'https://example.com/next' }),
    ).rejects.toThrow('Tab closed');
    expect(removeCompletedSpy).toHaveBeenCalledTimes(1);
  });

  it('persists SessionModeStore across SW restarts via TRUSTED_CONTEXTS storage.session, wires attach_tab/detach_tab/clear_session, and rejects get_session_mode', async () => {
    const setAccessLevelSpy = vi.spyOn(
      fakeBrowser.storage.session,
      'setAccessLevel',
    );
    const store1 = new SessionModeStore();
    await store1.setMode('sess-sw', 'act');
    expect(setAccessLevelSpy).toHaveBeenCalledWith({
      accessLevel: 'TRUSTED_CONTEXTS',
    });

    // Simulate MV3 service worker restart with a fresh SessionModeStore instance
    const store2 = new SessionModeStore();
    expect(await store2.getMode('sess-sw')).toBe('act');
    expect(await store2.getMode('sess-unknown')).toBe('read');

    const attachTab = vi.fn(async () => {});
    const detachTab = vi.fn(async () => {});
    const stubDriver: BrowserDriver = {
      attachTab,
      detachTab,
      getAttachedTabs: () => new Set<number>(),
      readPage: vi.fn(),
      actuate: vi.fn(),
      navigate: vi.fn(),
      manageTabs: vi.fn(),
      captureView: vi.fn(),
    };

    const attachRes = await handleControlRpc(
      { id: 'c-attach', action: 'attach_tab', sessionId: 'sess-sw', tabId: 7 },
      store2,
      stubDriver,
    );
    expect(attachRes).toEqual({
      id: 'c-attach',
      ok: true,
      result: { sessionId: 'sess-sw', tabId: 7, attached: true },
    });
    expect(attachTab).toHaveBeenCalledWith(7);

    const detachRes = await handleControlRpc(
      { id: 'c-detach', action: 'detach_tab', sessionId: 'sess-sw', tabId: 7 },
      store2,
      stubDriver,
    );
    expect(detachRes).toEqual({
      id: 'c-detach',
      ok: true,
      result: { sessionId: 'sess-sw', tabId: 7, detached: true },
    });
    expect(detachTab).toHaveBeenCalledWith(7);

    const clearRes = await handleControlRpc(
      { id: 'c-clear', action: 'clear_session', sessionId: 'sess-sw' },
      store2,
      stubDriver,
    );
    expect(clearRes).toEqual({
      id: 'c-clear',
      ok: true,
      result: { sessionId: 'sess-sw', cleared: true },
    });
    expect(await new SessionModeStore().getMode('sess-sw')).toBe('read');

    const removedGetModeRes = await handleControlRpc(
      { id: 'c-get', action: 'get_session_mode', sessionId: 'sess-sw' },
      store2,
      stubDriver,
    );
    expect(removedGetModeRes.ok).toBe(false);
    if (!removedGetModeRes.ok) {
      expect(removedGetModeRes.error.code).toBe('INVALID_PAYLOAD');
    }
  });

  it('derives fail-closed MUTATING_TOOLS and enforces shared tool-contract validation including forged click.url rejection', async () => {
    const readOnlySet = new Set(READ_ONLY_TOOLS);
    expect(MUTATING_TOOLS).toEqual(
      COMPILED_TOOLS.filter((tool) => !readOnlySet.has(tool)),
    );

    const forgedClick = parseToolPayload('click', {
      ref: 'f0_e1',
      url: 'https://evil.example/checkout',
    });
    expect(forgedClick.ok).toBe(false);

    const strippedClick = parseToolPayload('click', {
      ref: 'f0_e1',
      unexpectedField: 'ignored',
    });
    expect(strippedClick).toEqual({
      ok: true,
      call: { tool: 'click', payload: { ref: 'f0_e1' } },
    });

    const store = new SessionModeStore();
    await store.setMode('sess-act', 'act');
    const stubDriver: BrowserDriver = {
      attachTab: vi.fn(async () => {}),
      detachTab: vi.fn(async () => {}),
      getAttachedTabs: () => new Set<number>(),
      readPage: vi.fn(),
      actuate: vi.fn(),
      navigate: vi.fn(),
      manageTabs: vi.fn(),
      captureView: vi.fn(),
    };

    const badClickRpc = await handleToolRpc(
      {
        id: 'rpc-forged-url',
        sessionId: 'sess-act',
        tool: 'click',
        tabId: 1,
        payload: { ref: 'f0_e1', url: 'https://evil.example/pay' },
      },
      stubDriver,
      store,
    );
    expect(badClickRpc.ok).toBe(false);
    if (!badClickRpc.ok) {
      expect(badClickRpc.error.code).toBe('INVALID_PAYLOAD');
    }

    const emptySelectRpc = await handleToolRpc(
      {
        id: 'rpc-empty-select',
        sessionId: 'sess-act',
        tool: 'select_option',
        tabId: 1,
        payload: { ref: 'f0_e1', values: [] },
      },
      stubDriver,
      store,
    );
    expect(emptySelectRpc.ok).toBe(false);
    if (!emptySelectRpc.ok) {
      expect(emptySelectRpc.error.code).toBe('INVALID_PAYLOAD');
    }

    const emptyNavRpc = await handleToolRpc(
      {
        id: 'rpc-empty-nav',
        sessionId: 'sess-act',
        tool: 'navigate',
        tabId: 1,
        payload: { url: '   ' },
      },
      stubDriver,
      store,
    );
    expect(emptyNavRpc.ok).toBe(false);
    if (!emptyNavRpc.ok) {
      expect(emptyNavRpc.error.code).toBe('INVALID_PAYLOAD');
    }
    expect(stubDriver.actuate).not.toHaveBeenCalled();
    expect(stubDriver.navigate).not.toHaveBeenCalled();
  });
});
