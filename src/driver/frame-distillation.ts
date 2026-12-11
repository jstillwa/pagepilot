import { type Browser, browser } from 'wxt/browser';
import type {
  CollectSensitiveLayoutOptions,
  DistillFrameOptions,
  DistillFrameResult,
  SensitiveLayoutResult,
  SensitiveLayoutSnapshot,
} from '../injected/distiller';
import { getErrorMessage } from '../shared/errors';
import {
  DriverPermissionError,
  isPermissionErrorMessage,
  isUrlAllowed,
} from './errors';
import type {
  ActuatorCommand,
  DistilledElement,
  FrameSnapshot,
  ReadPageOptions,
  Rect,
  SkippedFrameInfo,
} from './types';

export type PageEngineOp = 'distill' | 'collectSensitiveLayout' | 'actuate';

export interface FrameMeta {
  frameId: number;
  parentFrameId: number;
  url: string;
}

export interface AccessibleFramesResult {
  injectable: FrameMeta[];
  skipped: SkippedFrameInfo[];
  frameEnumerationIncomplete: boolean;
}

export function dispatchPageEngine(op: PageEngineOp, arg: unknown): unknown {
  const engine = (
    globalThis as unknown as {
      __byokPageEngine?: {
        distill: (options?: DistillFrameOptions) => unknown;
        collectSensitiveLayout: (
          options?: CollectSensitiveLayoutOptions,
        ) => unknown;
        actuate: (command: ActuatorCommand) => unknown;
      };
    }
  ).__byokPageEngine;

  if (!engine) return { __byokCold: true };

  switch (op) {
    case 'distill':
      return engine.distill(arg as DistillFrameOptions | undefined);
    case 'collectSensitiveLayout':
      return engine.collectSensitiveLayout(
        arg as CollectSensitiveLayoutOptions | undefined,
      );
    case 'actuate':
      return engine.actuate(arg as ActuatorCommand);
  }
}

function isColdSentinel(value: unknown): value is { __byokCold: true } {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { __byokCold?: unknown }).__byokCold === true
  );
}

async function injectPageEngineFile(
  tabId: number,
  frameId: number,
  warmFrames: Set<string>,
): Promise<void> {
  await browser.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    world: 'ISOLATED',
    files: ['/page-engine.js'],
  });
  warmFrames.add(`${tabId}:${frameId}`);
}

export async function invokePageEngine<T>(
  tabId: number,
  frameId: number,
  op: PageEngineOp,
  arg: unknown,
  warmFrames: Set<string>,
): Promise<T | undefined> {
  const key = `${tabId}:${frameId}`;
  if (!warmFrames.has(key)) {
    await injectPageEngineFile(tabId, frameId, warmFrames);
  }

  const runDispatch = async (): Promise<unknown> => {
    const res = await browser.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      world: 'ISOLATED',
      func: dispatchPageEngine,
      args: [op, arg],
    });
    return res[0]?.result;
  };

  let result = await runDispatch();
  if (isColdSentinel(result)) {
    warmFrames.delete(key);
    await injectPageEngineFile(tabId, frameId, warmFrames);
    result = await runDispatch();
    if (isColdSentinel(result)) {
      warmFrames.delete(key);
      return undefined;
    }
  }
  return result as T | undefined;
}

export async function getAccessibleFrames(
  tab: Browser.tabs.Tab,
): Promise<AccessibleFramesResult> {
  const tabId = tab.id ?? -1;
  const skipped: SkippedFrameInfo[] = [];
  let rawFrames: Browser.webNavigation.GetAllFrameResultDetails[] | null = null;
  try {
    rawFrames = await browser.webNavigation.getAllFrames({ tabId });
  } catch {
    rawFrames = null;
  }

  if (!rawFrames || rawFrames.length === 0) {
    return {
      injectable: [{ frameId: 0, parentFrameId: -1, url: tab.url ?? '' }],
      skipped,
      frameEnumerationIncomplete: true,
    };
  }

  const injectable: FrameMeta[] = [];
  for (const f of rawFrames) {
    if (f.errorOccurred) {
      skipped.push({
        frameId: f.frameId,
        url: f.url,
        reason: 'injection-failed',
        detail: 'Frame navigation errorOccurred',
      });
    } else if (f.url && !isUrlAllowed(f.url)) {
      skipped.push({
        frameId: f.frameId,
        url: f.url,
        reason: 'restricted-scheme',
      });
    } else {
      injectable.push({
        frameId: f.frameId,
        parentFrameId: f.parentFrameId,
        url: f.url,
      });
    }
  }
  return { injectable, skipped, frameEnumerationIncomplete: false };
}

type FanOutItem<T> =
  | { ok: true; frame: FrameMeta; payload: T }
  | { ok: false; failed: SkippedFrameInfo };

async function fanOutFrames<T>(
  tabId: number,
  injectable: readonly FrameMeta[],
  op: PageEngineOp,
  buildArg: (frame: FrameMeta) => unknown,
  warmFrames: Set<string>,
  topErrorPrefix?: string,
): Promise<Array<FanOutItem<T>>> {
  const settled = await Promise.allSettled(
    injectable.map((frame) =>
      invokePageEngine<T>(
        tabId,
        frame.frameId,
        op,
        buildArg(frame),
        warmFrames,
      ),
    ),
  );
  const outcomes: Array<FanOutItem<T>> = [];

  for (let i = 0; i < settled.length; i += 1) {
    const outcome = settled[i];
    const frame = injectable[i];
    if (!outcome || !frame) continue;

    if (outcome.status === 'rejected') {
      const msg = getErrorMessage(outcome.reason);
      const reason = isPermissionErrorMessage(msg)
        ? 'permission-denied'
        : 'injection-failed';
      if (frame.frameId === 0) {
        if (reason === 'permission-denied')
          throw new DriverPermissionError(msg);
        throw new Error(topErrorPrefix ? `${topErrorPrefix} (${msg}).` : msg);
      }
      outcomes.push({
        ok: false,
        failed: { frameId: frame.frameId, url: frame.url, reason, detail: msg },
      });
      continue;
    }

    if (!outcome.value) {
      if (frame.frameId === 0) {
        throw new Error(
          topErrorPrefix
            ? `${topErrorPrefix.replace('failed', 'returned no result')}.`
            : 'Top frame distillation returned no result.',
        );
      }
      outcomes.push({
        ok: false,
        failed: {
          frameId: frame.frameId,
          url: frame.url,
          reason: 'injection-failed',
        },
      });
      continue;
    }

    outcomes.push({ ok: true, frame, payload: outcome.value });
  }
  return outcomes;
}

export async function distillTabFrames(
  tab: Browser.tabs.Tab,
  options: ReadPageOptions | undefined,
  warmFrames: Set<string>,
): Promise<{
  frames: FrameSnapshot[];
  elements: DistilledElement[];
  sensitiveRects: Rect[];
  skippedFrames: SkippedFrameInfo[];
}> {
  const { injectable, skipped } = await getAccessibleFrames(tab);
  const outcomes = await fanOutFrames<DistillFrameResult>(
    tab.id ?? -1,
    injectable,
    'distill',
    (f) => ({
      frameId: f.frameId,
      parentFrameId: f.parentFrameId,
      maxElements: options?.maxElements,
      includeHidden: options?.includeHidden,
      includeTree: false,
    }),
    warmFrames,
  );

  const frames: FrameSnapshot[] = [];
  const elements: DistilledElement[] = [];
  const sensitiveRects: Rect[] = [];

  for (const item of outcomes) {
    if (!item.ok) {
      skipped.push(item.failed);
      continue;
    }
    const { frame, payload } = item;
    if (payload.skipped) {
      skipped.push({
        frameId: payload.frameId,
        url: payload.url || frame.url,
        reason: payload.reason,
      });
      continue;
    }
    const { skipped: _s, ...snapshot } = payload;
    frames.push(snapshot);
    elements.push(...snapshot.elements);
    sensitiveRects.push(...snapshot.sensitiveRects);
  }
  return { frames, elements, sensitiveRects, skippedFrames: skipped };
}

export async function collectTabSensitiveLayout(
  tab: Browser.tabs.Tab,
  warmFrames: Set<string>,
): Promise<{ sensitiveRects: Rect[]; devicePixelRatio: number }> {
  const { injectable, skipped, frameEnumerationIncomplete } =
    await getAccessibleFrames(tab);
  if (frameEnumerationIncomplete) {
    throw new Error(
      'Screenshot aborted (screenshot-mask-incomplete): webNavigation.getAllFrames failed or returned no frames.',
    );
  }

  const outcomes = await fanOutFrames<SensitiveLayoutResult>(
    tab.id ?? -1,
    injectable,
    'collectSensitiveLayout',
    (f) => ({ frameId: f.frameId, parentFrameId: f.parentFrameId }),
    warmFrames,
    'Screenshot aborted: top-frame sensitive pre-scan failed',
  );

  let top: SensitiveLayoutSnapshot | null = null;
  const childSnapshots: Array<{
    url: string;
    snapshot: SensitiveLayoutSnapshot;
  }> = [];
  const failed: SkippedFrameInfo[] = [];
  for (const item of outcomes) {
    if (!item.ok) {
      failed.push(item.failed);
      continue;
    }
    if (item.payload.skipped) continue;
    if (item.frame.frameId === 0) top = item.payload;
    else childSnapshots.push({ url: item.frame.url, snapshot: item.payload });
  }
  if (!top) {
    throw new Error(
      'Screenshot aborted: top-frame sensitive pre-scan produced no snapshot.',
    );
  }

  const collectedRects: Rect[] = [...top.sensitiveRects];
  const topIframes = top.iframeRects ?? [];
  const maskedIndices = new Set<number>();
  const maskAt = (idx: number): void => {
    const entry = topIframes[idx];
    if (entry && !maskedIndices.has(idx)) {
      collectedRects.push(entry.rect);
      maskedIndices.add(idx);
    }
  };
  const maskAll = (label: string): void => {
    if (topIframes.length === 0) {
      throw new Error(
        `Screenshot aborted: ${label} child frame could not be localized for masking.`,
      );
    }
    for (let idx = 0; idx < topIframes.length; idx += 1) maskAt(idx);
  };

  for (const child of childSnapshots) {
    if (child.snapshot.sensitiveRects.length === 0) continue;
    const matching = topIframes
      .map((entry, idx) => (entry.url === child.url ? idx : -1))
      .filter((idx) => idx !== -1);
    const matchedIdx = matching[0];
    const box =
      matching.length === 1 && matchedIdx !== undefined
        ? topIframes[matchedIdx]?.rect
        : undefined;
    if (!box) {
      maskAll('sensitive');
      continue;
    }
    for (const r of child.snapshot.sensitiveRects) {
      const absX = Math.max(box.x, box.x + r.x);
      const absY = Math.max(box.y, box.y + r.y);
      const w = Math.min(r.width, Math.max(0, box.x + box.width - absX));
      const h = Math.min(r.height, Math.max(0, box.y + box.height - absY));
      if (w > 0 && h > 0)
        collectedRects.push({ x: absX, y: absY, width: w, height: h });
    }
  }

  let hasInaccessibleChild = false;
  const inaccessibleUrls = new Set<string>();
  for (const entry of [...skipped, ...failed]) {
    if (entry.reason === 'tracking-size') continue;
    hasInaccessibleChild = true;
    if (entry.url) inaccessibleUrls.add(entry.url);
  }
  if (hasInaccessibleChild) {
    let maskedSpecific = false;
    for (let idx = 0; idx < topIframes.length; idx += 1) {
      const entry = topIframes[idx];
      if (entry && inaccessibleUrls.has(entry.url)) {
        maskAt(idx);
        maskedSpecific = true;
      }
    }
    if (!maskedSpecific) maskAll('inaccessible');
  }

  return {
    sensitiveRects: collectedRects,
    devicePixelRatio: top.viewport.devicePixelRatio,
  };
}
