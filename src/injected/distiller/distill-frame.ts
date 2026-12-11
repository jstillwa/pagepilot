import type {
  AriaTreeNode,
  DistilledElement,
  FrameIframeRect,
  Rect,
  ScrollMetrics,
} from '../../driver/types';
import {
  getAccessibleName,
  getSafeRect,
  isElementVisible,
} from '../dom/accessibility';
import { ensureRefStore } from '../dom/ref-store';
import { classifyElementSensitivity } from '../dom/sensitivity';
import { getComposedChildren } from '../dom/shadow';
import { buildDistilledElement, type FileInputEntry } from './element-builder';
import {
  getImplicitRole,
  getScrollMetrics,
  hasCursorPointer,
  isNativeInteractive,
  SEMANTIC_CONTAINER_ROLES,
} from './metrics';
import type { DistillFrameOptions, DistillFrameResult } from './types';

const SKIPPED_NON_CONTENT_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
]);

export function distillFrame(
  options?: DistillFrameOptions,
): DistillFrameResult {
  const frameId = typeof options?.frameId === 'number' ? options.frameId : 0;
  const parentFrameId =
    typeof options?.parentFrameId === 'number' ? options.parentFrameId : -1;
  const maxElements =
    typeof options?.maxElements === 'number' && options.maxElements > 0
      ? Math.floor(options.maxElements)
      : 500;
  const includeHidden = options?.includeHidden === true;
  const includeTree = options?.includeTree !== false;

  const url = typeof location !== 'undefined' ? location.href : '';
  const origin = typeof location !== 'undefined' ? location.origin : '';
  const title = typeof document !== 'undefined' ? document.title : '';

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

  const refStore = ensureRefStore(frameId);
  const framePrefix = `f${frameId}_`;
  let refCounter = 0;
  const nextRef = (): string => {
    refCounter += 1;
    return `${framePrefix}e${refCounter}`;
  };

  const elements: DistilledElement[] = [];
  const sensitiveRects: Rect[] = [];
  const iframeRects: FrameIframeRect[] = [];
  const scrollContainers: Array<{ ref: string; metrics: ScrollMetrics }> = [];
  const fileInputs: FileInputEntry[] = [];
  let skippedHiddenCount = 0;
  const visited = new WeakSet<Node>();

  const visitNode = (
    node: Node,
    inShadowDom: boolean,
    shadowMode: 'open' | 'closed' | undefined,
    parentHasInteractivePointer: boolean,
    out: AriaTreeNode[],
  ): void => {
    if (visited.has(node)) return;
    visited.add(node);

    if (node.nodeType === 3) {
      if (!includeTree) return;
      const txt = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt) out.push({ role: 'text', text: txt.slice(0, 200) });
      return;
    }

    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (SKIPPED_NON_CONTENT_TAGS.has(tag)) return;

    const isFileInput =
      tag === 'input' &&
      ((el as HTMLInputElement).type || '').toLowerCase() === 'file';
    const visible = isElementVisible(el);
    if (!visible && !includeHidden && !isFileInput) {
      skippedHiddenCount += 1;
      return;
    }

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

    const rawRole = getImplicitRole(el);
    const pointerCursor = !parentHasInteractivePointer && hasCursorPointer(el);
    const nativeInteractive = isNativeInteractive(el, rawRole);
    const isPointerRoot = !nativeInteractive && pointerCursor && visible;
    const role = isPointerRoot && rawRole === 'generic' ? 'button' : rawRole;
    const scrollMetrics = visible ? getScrollMetrics(el) : null;

    const isActionable =
      nativeInteractive ||
      isPointerRoot ||
      isFileInput ||
      scrollMetrics !== null;

    let assignedRef: string | undefined;
    let distilledEl: DistilledElement | undefined;
    if (isActionable && elements.length < maxElements) {
      assignedRef = nextRef();
      refStore.set(assignedRef, el);
      distilledEl = buildDistilledElement(
        {
          el,
          frameId,
          tag,
          role,
          assignedRef,
          rect,
          inShadowDom,
          shadowMode,
          isPointerRoot,
          isFileInput,
          includeHidden,
          scrollMetrics,
          sensitiveReason,
        },
        scrollContainers,
        fileInputs,
      );
      elements.push(distilledEl);
    }

    const nextPointerState =
      parentHasInteractivePointer || nativeInteractive || isPointerRoot;

    if (!includeTree) {
      if (!sensitiveReason) {
        const composed = getComposedChildren(el, inShadowDom, shadowMode);
        for (const child of composed.nodes) {
          visitNode(
            child,
            composed.inShadow,
            composed.shadowMode,
            nextPointerState,
            out,
          );
        }
      }
      return;
    }

    const isSemantic =
      assignedRef !== undefined || SEMANTIC_CONTAINER_ROLES.has(role);
    const childOut: AriaTreeNode[] = isSemantic ? [] : out;

    // Suppress descendant text/traversal of sensitive elements so secrets inside
    // <textarea name="api_key"> or sensitive contenteditable fields never enter snapshot.tree.
    if (!sensitiveReason) {
      const composed = getComposedChildren(el, inShadowDom, shadowMode);
      for (const child of composed.nodes) {
        visitNode(
          child,
          composed.inShadow,
          composed.shadowMode,
          nextPointerState,
          childOut,
        );
      }
    }

    if (!isSemantic) return;

    const treeNode: AriaTreeNode = { role };
    if (assignedRef) treeNode.ref = assignedRef;
    const nodeName = distilledEl
      ? distilledEl.name
      : sensitiveReason
        ? ''
        : getAccessibleName(el, includeHidden);
    if (nodeName) treeNode.name = nodeName;
    if (role === 'heading' && /^h[1-6]$/.test(tag)) {
      treeNode.level = Number.parseInt(tag.slice(1), 10);
    }
    if (distilledEl) {
      if (distilledEl.value !== undefined) treeNode.value = distilledEl.value;
      if (distilledEl.checked !== undefined) {
        treeNode.checked = distilledEl.checked;
      }
      if (distilledEl.expanded !== undefined) {
        treeNode.expanded = distilledEl.expanded;
      }
      if (distilledEl.disabled) treeNode.disabled = true;
      if (distilledEl.selected !== undefined) {
        treeNode.selected = distilledEl.selected;
      }
    }
    if (childOut.length > 0) treeNode.children = childOut;
    out.push(treeNode);
  };

  const rootEl =
    typeof document !== 'undefined'
      ? document.body || document.documentElement
      : null;
  const treeChildren: AriaTreeNode[] = [];
  if (rootEl) visitNode(rootEl, false, undefined, false, treeChildren);

  const tree: AriaTreeNode = includeTree
    ? { role: 'WebArea', name: title, children: treeChildren }
    : { role: 'WebArea', name: title };

  const docScrollEl =
    typeof document !== 'undefined'
      ? document.scrollingElement || document.documentElement || document.body
      : null;
  if (docScrollEl) {
    const docMetrics = getScrollMetrics(docScrollEl);
    if (docMetrics) {
      scrollContainers.push({ ref: `${framePrefix}root`, metrics: docMetrics });
    }
  }

  return {
    skipped: false,
    frameId,
    parentFrameId,
    url,
    title,
    origin,
    viewport: {
      width: typeof window !== 'undefined' ? window.innerWidth : 0,
      height: typeof window !== 'undefined' ? window.innerHeight : 0,
      scrollX: typeof window !== 'undefined' ? window.scrollX : 0,
      scrollY: typeof window !== 'undefined' ? window.scrollY : 0,
      devicePixelRatio:
        typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
    },
    elements,
    tree,
    sensitiveRects,
    iframeRects,
    scrollContainers,
    fileInputs,
    skippedHiddenCount,
  };
}
