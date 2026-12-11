import type { FrameIframeRect, Rect } from '../../driver/types';
import { getSafeRect, isElementVisible } from '../dom/accessibility';
import { classifyElementSensitivity } from '../dom/sensitivity';
import { getComposedChildren } from '../dom/shadow';
import type {
  CollectSensitiveLayoutOptions,
  SensitiveLayoutResult,
} from './types';

const SKIPPED_NON_CONTENT_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
]);

export function collectSensitiveLayout(
  options?: CollectSensitiveLayoutOptions,
): SensitiveLayoutResult {
  const frameId = typeof options?.frameId === 'number' ? options.frameId : 0;
  const parentFrameId =
    typeof options?.parentFrameId === 'number' ? options.parentFrameId : -1;
  const url = typeof location !== 'undefined' ? location.href : '';

  if (frameId !== 0) {
    const w = typeof window !== 'undefined' ? window.innerWidth : 0;
    const h = typeof window !== 'undefined' ? window.innerHeight : 0;
    if (w < 10 || h < 10) {
      return {
        skipped: true,
        frameId,
        parentFrameId,
        url,
        reason: 'tracking-size',
      };
    }
  }

  const sensitiveRects: Rect[] = [];
  const iframeRects: FrameIframeRect[] = [];
  const visited = new WeakSet<Node>();

  const walk = (node: Node): void => {
    if (visited.has(node)) return;
    visited.add(node);
    if (node.nodeType !== 1) return;

    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (SKIPPED_NON_CONTENT_TAGS.has(tag)) return;

    const isFileInput =
      tag === 'input' &&
      ((el as HTMLInputElement).type || '').toLowerCase() === 'file';
    const visible = isElementVisible(el);
    if (!visible && !isFileInput) return;

    const sensitiveReason = classifyElementSensitivity(el);
    const rect = getSafeRect(el);
    if (sensitiveReason && rect.width > 0 && rect.height > 0) {
      sensitiveRects.push(rect);
    }
    if (tag === 'iframe' && visible && rect.width >= 10 && rect.height >= 10) {
      const iframeSrc =
        (el as HTMLIFrameElement).src || el.getAttribute('src') || '';
      iframeRects.push({ url: iframeSrc, rect });
    }

    if (!sensitiveReason) {
      const { nodes } = getComposedChildren(el, false, undefined);
      for (const child of nodes) {
        walk(child);
      }
    }
  };

  const rootEl =
    typeof document !== 'undefined'
      ? document.body || document.documentElement
      : null;
  if (rootEl) {
    walk(rootEl);
  }

  return {
    skipped: false,
    frameId,
    parentFrameId,
    url,
    viewport: {
      devicePixelRatio:
        typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
    },
    sensitiveRects,
    iframeRects,
  };
}
