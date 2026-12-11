import { browser } from 'wxt/browser';
import type { Rect, ScreenshotOptions, ScreenshotResult } from './types';

export interface OffscreenCanvasLike {
  width: number;
  height: number;
  getContext(contextId: '2d'): {
    drawImage(
      image: ImageBitmap,
      dx: number,
      dy: number,
      dw: number,
      dh: number,
    ): void;
    fillStyle: string;
    fillRect(x: number, y: number, w: number, h: number): void;
  } | null;
  convertToBlob(options?: { type?: string; quality?: number }): Promise<Blob>;
}

export interface ScreenshotRuntimeDeps {
  createCanvas?: (width: number, height: number) => OffscreenCanvasLike;
  decodeBitmap?: (blob: Blob) => Promise<ImageBitmap>;
  captureTab?: (
    windowId: number | undefined,
    options: { format: 'png' | 'jpeg'; quality?: number },
  ) => Promise<string>;
  getTab?: (tabId: number) => Promise<{ windowId?: number }>;
  afterCapture?: () => Promise<void>;
}

function decodeDataUrlToBlob(dataUrl: string): Blob {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) {
    throw new Error('Invalid screenshot data URL');
  }
  const header = dataUrl.slice(0, commaIdx);
  const base64Body = dataUrl.slice(commaIdx + 1);
  const mimeMatch = /^data:([^;]+);base64$/i.exec(header);
  const mimeType = mimeMatch?.[1] ?? 'image/png';

  const bin = atob(base64Body);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

async function encodeBlobToDataUrl(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  const CHUNK_SIZE = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  const base64 = btoa(binary);
  const mimeType = blob.type || 'image/png';
  return `data:${mimeType};base64,${base64}`;
}

function clampRectToCanvas(
  rect: Rect,
  dpr: number,
  scaleX: number,
  scaleY: number,
  canvasWidth: number,
  canvasHeight: number,
): Rect | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  const PAD = 2;
  const rawX = Math.floor(rect.x * dpr * scaleX) - PAD;
  const rawY = Math.floor(rect.y * dpr * scaleY) - PAD;
  const rawRight = Math.ceil((rect.x + rect.width) * dpr * scaleX) + PAD;
  const rawBottom = Math.ceil((rect.y + rect.height) * dpr * scaleY) + PAD;

  const x = Math.max(0, Math.min(canvasWidth, rawX));
  const y = Math.max(0, Math.min(canvasHeight, rawY));
  const right = Math.max(0, Math.min(canvasWidth, rawRight));
  const bottom = Math.max(0, Math.min(canvasHeight, rawBottom));
  const width = right - x;
  const height = bottom - y;

  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

export async function processScreenshotDataUrl(
  rawDataUrl: string,
  options?: ScreenshotOptions,
  deps?: ScreenshotRuntimeDeps,
): Promise<ScreenshotResult> {
  const maxDimension =
    typeof options?.maxDimension === 'number' && options.maxDimension > 0
      ? Math.floor(options.maxDimension)
      : 1280;
  const format = options?.format === 'jpeg' ? 'jpeg' : 'png';
  const mimeType: 'image/png' | 'image/jpeg' =
    format === 'jpeg' ? 'image/jpeg' : 'image/png';
  const dpr =
    typeof options?.devicePixelRatio === 'number' &&
    options.devicePixelRatio > 0
      ? options.devicePixelRatio
      : 1;

  const blob = decodeDataUrlToBlob(rawDataUrl);

  const decodeBitmap =
    deps?.decodeBitmap ??
    (async (b: Blob) => {
      if (typeof createImageBitmap !== 'function') {
        throw new Error('createImageBitmap is unavailable in this environment');
      }
      return createImageBitmap(b);
    });

  const createCanvas =
    deps?.createCanvas ??
    ((w: number, h: number): OffscreenCanvasLike => {
      if (typeof OffscreenCanvas !== 'function') {
        throw new Error('OffscreenCanvas is unavailable in this environment');
      }
      return new OffscreenCanvas(w, h) as unknown as OffscreenCanvasLike;
    });

  const bitmap = await decodeBitmap(blob);
  try {
    const originalWidth = Math.max(1, bitmap.width);
    const originalHeight = Math.max(1, bitmap.height);
    const longEdge = Math.max(originalWidth, originalHeight);

    const targetScale = longEdge > maxDimension ? maxDimension / longEdge : 1;
    const width = Math.max(1, Math.round(originalWidth * targetScale));
    const height = Math.max(1, Math.round(originalHeight * targetScale));
    const scaleX = width / originalWidth;
    const scaleY = height / originalHeight;
    const scale = originalWidth >= originalHeight ? scaleX : scaleY;
    const inverseScale =
      longEdge > maxDimension
        ? originalWidth >= originalHeight
          ? originalWidth / width
          : originalHeight / height
        : 1;

    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Failed to acquire 2D context on OffscreenCanvas');
    }

    ctx.drawImage(bitmap, 0, 0, width, height);

    let maskedRectCount = 0;
    const rects = options?.sensitiveRects ?? [];
    if (rects.length > 0) {
      ctx.fillStyle = '#111827';
      for (const rect of rects) {
        const clamped = clampRectToCanvas(
          rect,
          dpr,
          scaleX,
          scaleY,
          width,
          height,
        );
        if (clamped) {
          ctx.fillRect(clamped.x, clamped.y, clamped.width, clamped.height);
          maskedRectCount += 1;
        }
      }
    }

    const outBlob = await canvas.convertToBlob({
      type: mimeType,
      quality: format === 'jpeg' ? (options?.quality ?? 0.85) : undefined,
    });
    const dataUrl = await encodeBlobToDataUrl(outBlob);

    return {
      dataUrl,
      mimeType,
      originalWidth,
      originalHeight,
      width,
      height,
      scale,
      inverseScale,
      maskedRectCount,
    };
  } finally {
    bitmap.close?.();
  }
}

export async function captureAndMaskScreenshot(
  tabId: number,
  options?: ScreenshotOptions,
  deps?: ScreenshotRuntimeDeps,
): Promise<ScreenshotResult> {
  const getTab = deps?.getTab ?? (async (id: number) => browser.tabs.get(id));
  const captureTab =
    deps?.captureTab ??
    (async (
      windowId: number | undefined,
      details: { format: 'png' | 'jpeg'; quality?: number },
    ) => browser.tabs.captureVisibleTab(windowId, details));

  const tab = await getTab(tabId);
  const rawDataUrl = await captureTab(tab.windowId, {
    format: 'png',
  });

  if (deps?.afterCapture) {
    await deps.afterCapture();
  }

  return processScreenshotDataUrl(rawDataUrl, options, deps);
}
