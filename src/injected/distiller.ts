import type {
  AriaTreeNode,
  DistilledElement,
  FrameSnapshot,
  Rect,
  ScrollMetrics,
  SelectOptionInfo,
  VirtualizationHints,
} from '../driver/types';

export interface DistillFrameOptions {
  frameId?: number;
  parentFrameId?: number;
  maxElements?: number;
  includeHidden?: boolean;
  skipTrackingCheck?: boolean;
}

export interface DistillSkippedResult {
  skipped: true;
  frameId: number;
  parentFrameId: number;
  url: string;
  reason: 'tracking-size';
}

export type DistillFrameResult =
  | ({ skipped: false } & FrameSnapshot)
  | DistillSkippedResult;

interface RefStoreHost {
  __byokElementRefs?: Map<string, Element>;
}

export function resolveElementRef(ref: string): Element | null {
  const host = globalThis as unknown as RefStoreHost;
  const map = host.__byokElementRefs;
  if (!map) return null;
  const el = map.get(ref);
  if (!el?.isConnected) return null;
  return el;
}

export function clearElementRefs(frameId?: number): void {
  const host = globalThis as unknown as RefStoreHost;
  const map = host.__byokElementRefs;
  if (!map) return;
  if (frameId === undefined) {
    map.clear();
    return;
  }
  const prefix = `f${frameId}_`;
  for (const key of map.keys()) {
    if (key.startsWith(prefix)) {
      map.delete(key);
    }
  }
}

/**
 * Self-contained pure-JS ARIA/DOM snapshot distiller designed for injection
 * via MV3 scripting.executeScript({ func: distillFrame }).
 *
 * All helpers are nested so Function.prototype.toString() serializes cleanly
 * with zero module-scope closures.
 */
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

  const url = typeof location !== 'undefined' ? location.href : '';
  const origin = typeof location !== 'undefined' ? location.origin : '';
  const title = typeof document !== 'undefined' ? document.title : '';

  if (!options?.skipTrackingCheck && frameId !== 0) {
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

  const host = globalThis as unknown as RefStoreHost;
  if (!host.__byokElementRefs) {
    host.__byokElementRefs = new Map<string, Element>();
  }
  const refStore = host.__byokElementRefs;
  const framePrefix = `f${frameId}_`;
  for (const key of refStore.keys()) {
    if (key.startsWith(framePrefix)) {
      refStore.delete(key);
    }
  }

  let refCounter = 0;
  const nextRef = (): string => {
    refCounter += 1;
    return `${framePrefix}e${refCounter}`;
  };

  const getShadowRoot = (
    el: Element,
  ): { root: ShadowRoot; mode: 'open' | 'closed' } | null => {
    const chromeObj = (
      globalThis as unknown as {
        chrome?: {
          dom?: { openOrClosedShadowRoot?: (e: Element) => ShadowRoot | null };
        };
      }
    ).chrome;
    const openOrClosedFn = chromeObj?.dom?.openOrClosedShadowRoot;
    if (typeof openOrClosedFn === 'function') {
      try {
        const sr = openOrClosedFn(el);
        if (sr) {
          return { root: sr, mode: el.shadowRoot === sr ? 'open' : 'closed' };
        }
      } catch {
        // Ignore unavailable chrome.dom on non-element nodes.
      }
    }

    const mozillaProp = (
      el as unknown as { openOrClosedShadowRoot?: ShadowRoot | null }
    ).openOrClosedShadowRoot;
    if (mozillaProp) {
      return {
        root: mozillaProp,
        mode: el.shadowRoot === mozillaProp ? 'open' : 'closed',
      };
    }

    if (el.shadowRoot) {
      return { root: el.shadowRoot, mode: 'open' };
    }
    return null;
  };

  const isLuhnValid = (raw: string): boolean => {
    const digits = raw.replace(/[\s-]/g, '');
    if (!/^\d{13,19}$/.test(digits)) return false;
    let sum = 0;
    let alt = false;
    for (let i = digits.length - 1; i >= 0; i -= 1) {
      let n = Number.parseInt(digits.charAt(i), 10);
      if (alt) {
        n *= 2;
        if (n > 9) n -= 9;
      }
      sum += n;
      alt = !alt;
    }
    return sum % 10 === 0;
  };

  const SENSITIVE_NAME_RE =
    /\b(pass(word|wd|code|phrase)?|secret|token|api[_-]?key|auth|otp|pin|cvv|cvc|csc|card[_-]?(number|num)|ccnum|ssn|social[_-]?security)\b/i;

  const classifySensitivity = (el: Element): string | null => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      const input = el as HTMLInputElement;
      const type = (input.type || 'text').toLowerCase();
      if (type === 'password') return 'password-input';
      if (type === 'hidden') return 'hidden-input';
      if (type === 'file') return 'file-input';

      const ac = (input.getAttribute('autocomplete') || '').toLowerCase();
      if (
        ac.startsWith('cc-') ||
        ac === 'one-time-code' ||
        ac.endsWith('-password')
      ) {
        return `autocomplete:${ac}`;
      }

      const descriptors = [
        input.name,
        input.id,
        input.getAttribute('aria-label') || '',
        input.placeholder || '',
      ].join(' ');
      if (SENSITIVE_NAME_RE.test(descriptors)) {
        return 'sensitive-field-name';
      }

      if (input.value && isLuhnValid(input.value)) {
        return 'luhn-card-number';
      }
    }

    if (tag === 'textarea') {
      const ta = el as HTMLTextAreaElement;
      const descriptors = [
        ta.name,
        ta.id,
        ta.getAttribute('aria-label') || '',
      ].join(' ');
      if (SENSITIVE_NAME_RE.test(descriptors)) {
        return 'sensitive-field-name';
      }
      if (ta.value && isLuhnValid(ta.value)) {
        return 'luhn-card-number';
      }
    }

    const ce = el.getAttribute('contenteditable');
    if (ce === '' || ce === 'true' || (el as HTMLElement).isContentEditable) {
      const descriptors = [
        el.getAttribute('name') || '',
        el.id,
        el.getAttribute('aria-label') || '',
      ].join(' ');
      if (SENSITIVE_NAME_RE.test(descriptors)) {
        return 'sensitive-field-name';
      }
      if (el.textContent && isLuhnValid(el.textContent)) {
        return 'luhn-card-number';
      }
    }

    return null;
  };

  const getStyle = (el: Element): CSSStyleDeclaration | null => {
    try {
      return typeof getComputedStyle === 'function'
        ? getComputedStyle(el)
        : null;
    } catch {
      return null;
    }
  };

  const isElementVisible = (el: Element): boolean => {
    if (el.hasAttribute('hidden')) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (el.hasAttribute('inert')) return false;

    const style = getStyle(el);
    if (style) {
      if (style.display === 'none') return false;
      if (style.visibility === 'hidden' || style.visibility === 'collapse') {
        return false;
      }
      const opacity = Number.parseFloat(style.opacity);
      if (!Number.isNaN(opacity) && opacity <= 0) return false;
    }

    // Elements with display: contents (including <slot>) have no layout box of
    // their own, so Element.checkVisibility() returns false even when their
    // children or assignedNodes are visible.
    if (el.tagName.toLowerCase() === 'slot' || style?.display === 'contents') {
      return true;
    }

    const checkVis = (
      el as unknown as {
        checkVisibility?: (opts?: {
          checkOpacity?: boolean;
          checkVisibilityCSS?: boolean;
        }) => boolean;
      }
    ).checkVisibility;
    if (typeof checkVis === 'function') {
      try {
        if (
          !checkVis.call(el, { checkOpacity: true, checkVisibilityCSS: true })
        ) {
          return false;
        }
      } catch {
        // Fallback to style checks above.
      }
    }

    return true;
  };

  const getSafeRect = (el: Element): Rect => {
    try {
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.x * 100) / 100,
        y: Math.round(r.y * 100) / 100,
        width: Math.round(r.width * 100) / 100,
        height: Math.round(r.height * 100) / 100,
      };
    } catch {
      return { x: 0, y: 0, width: 0, height: 0 };
    }
  };

  const getScrollMetrics = (el: Element): ScrollMetrics | null => {
    const style = getStyle(el);
    if (style?.display === 'inline') {
      return null;
    }

    const overflowY = style?.overflowY || '';
    const overflowX = style?.overflowX || '';
    const isScrollStyled =
      overflowY === 'auto' ||
      overflowY === 'scroll' ||
      overflowY === 'overlay' ||
      overflowX === 'auto' ||
      overflowX === 'scroll' ||
      overflowX === 'overlay';

    const scrollHeight = el.scrollHeight || 0;
    const clientHeight = el.clientHeight || 0;
    const scrollWidth = el.scrollWidth || 0;
    const clientWidth = el.clientWidth || 0;
    // Gecko reports non-zero scrollHeight/scrollWidth on non-replaced inline or
    // zero-clientHeight boxes where clientHeight/clientWidth is 0.
    const canScrollY = clientHeight > 0 && scrollHeight > clientHeight + 1;
    const canScrollX = clientWidth > 0 && scrollWidth > clientWidth + 1;

    if (!isScrollStyled && !(canScrollY || canScrollX)) {
      return null;
    }

    if (isScrollStyled && clientHeight === 0 && clientWidth === 0) {
      return null;
    }

    const scrollTop = el.scrollTop || 0;
    const scrollLeft = el.scrollLeft || 0;
    return {
      scrollTop,
      scrollLeft,
      scrollHeight,
      scrollWidth,
      clientHeight,
      clientWidth,
      canScrollUp: scrollTop > 0,
      canScrollDown: canScrollY && scrollTop + clientHeight < scrollHeight - 1,
      canScrollLeft: scrollLeft > 0,
      canScrollRight: canScrollX && scrollLeft + clientWidth < scrollWidth - 1,
    };
  };

  const getImplicitRole = (el: Element): string => {
    const explicit = (el.getAttribute('role') || '').trim().split(/\s+/)[0];
    if (explicit) return explicit;

    const tag = el.tagName.toLowerCase();
    switch (tag) {
      case 'a':
        return el.hasAttribute('href') ? 'link' : 'generic';
      case 'area':
        return el.hasAttribute('href') ? 'link' : 'generic';
      case 'article':
        return 'article';
      case 'aside':
        return 'complementary';
      case 'button':
      case 'summary':
        return 'button';
      case 'details':
        return 'group';
      case 'dialog':
        return 'dialog';
      case 'footer':
        return 'contentinfo';
      case 'form':
        return 'form';
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        return 'heading';
      case 'header':
        return 'banner';
      case 'img':
        return el.getAttribute('alt') === '' ? 'presentation' : 'img';
      case 'input': {
        const type = ((el as HTMLInputElement).type || 'text').toLowerCase();
        if (
          type === 'button' ||
          type === 'submit' ||
          type === 'reset' ||
          type === 'image' ||
          type === 'file'
        ) {
          return 'button';
        }
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'range') return 'slider';
        if (type === 'number') return 'spinbutton';
        if (type === 'search') return 'searchbox';
        if (el.hasAttribute('list')) return 'combobox';
        return 'textbox';
      }
      case 'li':
        return 'listitem';
      case 'main':
        return 'main';
      case 'nav':
        return 'navigation';
      case 'ol':
      case 'ul':
        return 'list';
      case 'option':
        return 'option';
      case 'select':
        return (el as HTMLSelectElement).multiple ||
          (el as HTMLSelectElement).size > 1
          ? 'listbox'
          : 'combobox';
      case 'table':
        return 'table';
      case 'td':
        return 'cell';
      case 'textarea':
        return 'textbox';
      case 'th':
        return 'columnheader';
      case 'tr':
        return 'row';
      default: {
        const ce = el.getAttribute('contenteditable');
        if (
          ce === '' ||
          ce === 'true' ||
          (el as HTMLElement).isContentEditable
        ) {
          return 'textbox';
        }
        return 'generic';
      }
    }
  };

  const INTERACTIVE_ROLES = new Set([
    'button',
    'link',
    'textbox',
    'searchbox',
    'checkbox',
    'radio',
    'combobox',
    'listbox',
    'option',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'switch',
    'tab',
    'slider',
    'spinbutton',
    'treeitem',
  ]);

  const SEMANTIC_CONTAINER_ROLES = new Set([
    'heading',
    'dialog',
    'alertdialog',
    'navigation',
    'main',
    'form',
    'table',
    'row',
    'list',
    'listitem',
    'article',
    'banner',
    'contentinfo',
    'complementary',
    'region',
    'img',
  ]);

  const collectVisibleText = (node: Node, depth = 0): string => {
    if (depth > 20) return '';
    if (node.nodeType === 3) {
      return (node.textContent || '').replace(/\s+/g, ' ');
    }
    if (node.nodeType !== 1) return '';
    const el = node as Element;
    if (!includeHidden && !isElementVisible(el)) return '';
    const tag = el.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'noscript') return '';
    if (classifySensitivity(el)) return '';

    const sr = getShadowRoot(el);
    if (sr) {
      let out = '';
      for (const child of sr.root.childNodes) {
        out += collectVisibleText(child, depth + 1);
      }
      return out;
    }

    if (tag === 'slot') {
      const assigned = (el as HTMLSlotElement).assignedNodes?.({
        flatten: true,
      });
      const nodes =
        assigned && assigned.length > 0 ? assigned : Array.from(el.childNodes);
      let out = '';
      for (const child of nodes) {
        out += collectVisibleText(child, depth + 1);
      }
      return out;
    }

    let out = '';
    for (const child of el.childNodes) {
      out += collectVisibleText(child, depth + 1);
    }
    return out;
  };

  const getAccessibleName = (el: Element): string => {
    const rootNode = el.getRootNode?.() as Document | ShadowRoot | undefined;
    const queryRoot =
      rootNode && typeof rootNode.getElementById === 'function'
        ? rootNode
        : document;

    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts: string[] = [];
      for (const id of labelledBy.trim().split(/\s+/)) {
        const target = queryRoot.getElementById(id);
        if (target) {
          const text = collectVisibleText(target).trim();
          if (text) parts.push(text);
        }
      }
      if (parts.length > 0) return parts.join(' ').slice(0, 200);
    }

    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel?.trim()) {
      return ariaLabel.trim().slice(0, 200);
    }

    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const id = el.getAttribute('id');
      if (id && rootNode && 'querySelector' in rootNode) {
        try {
          const escaped =
            typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
              ? CSS.escape(id)
              : id.replace(/["\\]/g, '\\$&');
          const lbl = rootNode.querySelector(`label[for="${escaped}"]`);
          if (lbl) {
            const txt = collectVisibleText(lbl).trim();
            if (txt) return txt.slice(0, 200);
          }
        } catch {
          // Ignore selector edge cases.
        }
      }
      const parentLabel = el.closest?.('label');
      if (parentLabel) {
        const txt = collectVisibleText(parentLabel).trim();
        if (txt) return txt.slice(0, 200);
      }
      if (tag === 'input') {
        const input = el as HTMLInputElement;
        if (
          (input.type === 'button' ||
            input.type === 'submit' ||
            input.type === 'reset') &&
          input.value
        ) {
          return input.value.trim().slice(0, 200);
        }
      }
      const placeholder = el.getAttribute('placeholder');
      if (placeholder?.trim()) {
        return placeholder.trim().slice(0, 200);
      }
    }

    if (
      tag === 'img' ||
      (tag === 'input' && (el as HTMLInputElement).type === 'image')
    ) {
      const alt = el.getAttribute('alt');
      if (alt?.trim()) return alt.trim().slice(0, 200);
    }

    const titleAttr = el.getAttribute('title');
    if (titleAttr?.trim()) {
      return titleAttr.trim().slice(0, 200);
    }

    return collectVisibleText(el).trim().slice(0, 200);
  };

  const fnv1aHex = (input: string): string => {
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i += 1) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  };

  const computeRecordFingerprint = (el: Element): string => {
    let cur: Element | null = el.parentElement;
    let recordEl: Element | null = null;
    while (cur) {
      const tag = cur.tagName.toLowerCase();
      const role = (cur.getAttribute('role') || '').toLowerCase();
      if (
        tag === 'tr' ||
        tag === 'li' ||
        tag === 'article' ||
        tag === 'form' ||
        role === 'row' ||
        role === 'listitem' ||
        role === 'article' ||
        role === 'option' ||
        role === 'menuitem'
      ) {
        recordEl = cur;
        break;
      }
      cur = cur.parentElement;
    }

    const scopeEl = recordEl || el.parentElement || el;
    const scopeTag = scopeEl.tagName.toLowerCase();
    const scopeRole = scopeEl.getAttribute('role') || '';
    const scopeText = collectVisibleText(scopeEl).trim().slice(0, 300);
    return fnv1aHex(`${scopeTag}|${scopeRole}|${scopeText}`);
  };

  const readVirtualizationHints = (
    el: Element,
  ): VirtualizationHints | undefined => {
    const parseOptInt = (attr: string): number | undefined => {
      const raw = el.getAttribute(attr);
      if (raw === null) return undefined;
      const num = Number.parseInt(raw, 10);
      return Number.isNaN(num) ? undefined : num;
    };
    const rowCount = parseOptInt('aria-rowcount');
    const colCount = parseOptInt('aria-colcount');
    const posInSet = parseOptInt('aria-posinset');
    const setSize = parseOptInt('aria-setsize');
    if (
      rowCount === undefined &&
      colCount === undefined &&
      posInSet === undefined &&
      setSize === undefined
    ) {
      return undefined;
    }
    return { rowCount, colCount, posInSet, setSize };
  };

  const elements: DistilledElement[] = [];
  const sensitiveRects: Rect[] = [];
  const iframeRects: Array<{ url: string; rect: Rect }> = [];
  const scrollContainers: Array<{ ref: string; metrics: ScrollMetrics }> = [];
  const fileInputs: Array<{
    ref: string;
    name: string;
    accept?: string;
    multiple?: boolean;
  }> = [];
  let skippedHiddenCount = 0;
  const visited = new WeakSet<Node>();

  const hasCursorPointer = (el: Element): boolean => {
    const style = getStyle(el);
    return style?.cursor === 'pointer';
  };

  const isNativeInteractive = (el: Element, role: string): boolean => {
    if (INTERACTIVE_ROLES.has(role)) return true;
    const tag = el.tagName.toLowerCase();
    if (
      tag === 'input' ||
      tag === 'textarea' ||
      tag === 'select' ||
      tag === 'button'
    ) {
      return true;
    }
    if (tag === 'a' && el.hasAttribute('href')) return true;
    const ce = el.getAttribute('contenteditable');
    if (ce === '' || ce === 'true' || (el as HTMLElement).isContentEditable) {
      return true;
    }
    const tabIndex = el.getAttribute('tabindex');
    if (tabIndex !== null && tabIndex !== '-1') return true;
    return false;
  };

  const visitNode = (
    node: Node,
    inShadowDom: boolean,
    shadowMode: 'open' | 'closed' | undefined,
    parentHasInteractivePointer: boolean,
  ): AriaTreeNode[] => {
    if (visited.has(node)) return [];
    visited.add(node);

    if (node.nodeType === 3) {
      const txt = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt) return [];
      return [{ role: 'text', text: txt.slice(0, 200) }];
    }

    if (node.nodeType !== 1) return [];
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (
      tag === 'script' ||
      tag === 'style' ||
      tag === 'noscript' ||
      tag === 'template'
    ) {
      return [];
    }

    const isFileInput =
      tag === 'input' &&
      ((el as HTMLInputElement).type || '').toLowerCase() === 'file';
    const isHiddenInput =
      tag === 'input' &&
      ((el as HTMLInputElement).type || '').toLowerCase() === 'hidden';

    const visible = isElementVisible(el);
    if (!visible && !includeHidden && !isFileInput) {
      if (isHiddenInput) {
        const reason = classifySensitivity(el);
        if (reason) {
          // Hidden inputs are never added to visible elements, only noted as non-exposed.
          skippedHiddenCount += 1;
        }
        return [];
      }
      skippedHiddenCount += 1;
      return [];
    }

    const sensitiveReason = classifySensitivity(el);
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

      const name = getAccessibleName(el);
      const owningForm = el.closest?.('form') as HTMLFormElement | null;
      const formAction = owningForm?.getAttribute('action') || undefined;
      const formMethod = owningForm?.getAttribute('method') || undefined;

      let value: string | undefined;
      if (sensitiveReason) {
        if (tag === 'input' && (el as HTMLInputElement).value) {
          value = '[REDACTED]';
        } else if (
          tag === 'textarea' &&
          ((el as HTMLTextAreaElement).value || (el.textContent || '').trim())
        ) {
          value = '[REDACTED]';
        } else if (
          (el.getAttribute('contenteditable') === 'true' ||
            el.getAttribute('contenteditable') === '' ||
            (el as HTMLElement).isContentEditable) &&
          (el.textContent || '').trim()
        ) {
          value = '[REDACTED]';
        }
      } else if (tag === 'input') {
        const input = el as HTMLInputElement;
        if (
          input.type !== 'checkbox' &&
          input.type !== 'radio' &&
          input.value
        ) {
          value = input.value.slice(0, 200);
        }
      } else if (tag === 'textarea') {
        const ta = el as HTMLTextAreaElement;
        if (ta.value) value = ta.value.slice(0, 200);
      } else if (tag === 'select') {
        value = (el as HTMLSelectElement).value;
      } else if (
        el.getAttribute('contenteditable') === 'true' ||
        el.getAttribute('contenteditable') === '' ||
        (el as HTMLElement).isContentEditable
      ) {
        value = collectVisibleText(el).trim().slice(0, 200);
      }

      let checked: boolean | 'mixed' | undefined;
      const ariaChecked = el.getAttribute('aria-checked');
      if (ariaChecked === 'mixed') checked = 'mixed';
      else if (ariaChecked === 'true') checked = true;
      else if (ariaChecked === 'false') checked = false;
      else if (
        tag === 'input' &&
        ((el as HTMLInputElement).type === 'checkbox' ||
          (el as HTMLInputElement).type === 'radio')
      ) {
        checked = (el as HTMLInputElement).checked;
      }

      const ariaExpanded = el.getAttribute('aria-expanded');
      const expanded =
        ariaExpanded === 'true'
          ? true
          : ariaExpanded === 'false'
            ? false
            : undefined;

      const ariaSelected = el.getAttribute('aria-selected');
      const selected =
        ariaSelected === 'true'
          ? true
          : ariaSelected === 'false'
            ? false
            : tag === 'option'
              ? (el as HTMLOptionElement).selected
              : undefined;

      const disabled =
        (el as HTMLButtonElement).disabled === true ||
        el.getAttribute('aria-disabled') === 'true'
          ? true
          : undefined;

      const required =
        (el as HTMLInputElement).required === true ||
        el.getAttribute('aria-required') === 'true'
          ? true
          : undefined;

      const readonly =
        (el as HTMLInputElement).readOnly === true ||
        el.getAttribute('aria-readonly') === 'true'
          ? true
          : undefined;

      let selectOptions: SelectOptionInfo[] | undefined;
      if (tag === 'select') {
        selectOptions = Array.from((el as HTMLSelectElement).options).map(
          (opt) => ({
            value: opt.value,
            label: opt.label || opt.text,
            selected: opt.selected,
            disabled: opt.disabled,
          }),
        );
      }

      const distilled: DistilledElement = {
        ref: assignedRef,
        frameId,
        tag,
        role,
        name,
        rect,
        recordFingerprint: computeRecordFingerprint(el),
      };

      if (value !== undefined) distilled.value = value;
      if (tag === 'input' || tag === 'textarea') {
        const ph = el.getAttribute('placeholder');
        if (ph) distilled.placeholder = ph;
      }
      if (checked !== undefined) distilled.checked = checked;
      if (selected !== undefined) distilled.selected = selected;
      if (disabled) distilled.disabled = true;
      if (expanded !== undefined) distilled.expanded = expanded;
      if (required) distilled.required = true;
      if (readonly) distilled.readonly = true;
      if (tag === 'input') {
        distilled.inputType = (
          (el as HTMLInputElement).type || 'text'
        ).toLowerCase();
        const ac = el.getAttribute('autocomplete');
        if (ac) distilled.autocomplete = ac;
      }
      if (tag === 'a') {
        const href = el.getAttribute('href');
        if (href) distilled.href = href;
      }
      if (isFileInput) {
        const input = el as HTMLInputElement;
        if (input.accept) distilled.accept = input.accept;
        if (input.multiple) distilled.multiple = true;
        fileInputs.push({
          ref: assignedRef,
          name: name || input.name || 'file',
          accept: input.accept || undefined,
          multiple: input.multiple || undefined,
        });
      }
      if (
        el.getAttribute('contenteditable') === 'true' ||
        el.getAttribute('contenteditable') === '' ||
        (el as HTMLElement).isContentEditable
      ) {
        distilled.contentEditable = true;
      }
      if (inShadowDom) {
        distilled.inShadowDom = true;
        distilled.shadowMode = shadowMode;
      }
      if (isPointerRoot) distilled.cursorPointer = true;
      if (formAction) distilled.formAction = formAction;
      if (formMethod) distilled.formMethod = formMethod;
      if (selectOptions) distilled.options = selectOptions;
      if (scrollMetrics) {
        distilled.scrollMetrics = scrollMetrics;
        scrollContainers.push({ ref: assignedRef, metrics: scrollMetrics });
      }
      const virt = readVirtualizationHints(el);
      if (virt) distilled.virtualization = virt;
      if (sensitiveReason) {
        distilled.sensitive = true;
        distilled.sensitiveReason = sensitiveReason;
      }

      elements.push(distilled);
      distilledEl = distilled;
    }

    const childNodesResult: AriaTreeNode[] = [];
    const nextPointerState =
      parentHasInteractivePointer || nativeInteractive || isPointerRoot;

    // Suppress descendant text nodes of sensitive elements so secrets inside
    // <textarea name="api_key"> or sensitive contenteditable fields never leak
    // into snapshot.tree.
    if (!sensitiveReason) {
      const sr = getShadowRoot(el);
      if (sr) {
        for (const child of sr.root.childNodes) {
          childNodesResult.push(
            ...visitNode(child, true, sr.mode, nextPointerState),
          );
        }
      } else if (tag === 'slot') {
        const assigned = (el as HTMLSlotElement).assignedNodes?.({
          flatten: true,
        });
        const nodes =
          assigned && assigned.length > 0
            ? assigned
            : Array.from(el.childNodes);
        for (const child of nodes) {
          childNodesResult.push(
            ...visitNode(child, inShadowDom, shadowMode, nextPointerState),
          );
        }
      } else {
        for (const child of el.childNodes) {
          childNodesResult.push(
            ...visitNode(child, inShadowDom, shadowMode, nextPointerState),
          );
        }
      }
    }

    const isSemantic =
      assignedRef !== undefined || SEMANTIC_CONTAINER_ROLES.has(role);

    if (!isSemantic) {
      return childNodesResult;
    }

    const treeNode: AriaTreeNode = {
      role,
    };
    if (assignedRef) treeNode.ref = assignedRef;
    const nodeName = distilledEl ? distilledEl.name : getAccessibleName(el);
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
    if (childNodesResult.length > 0) {
      treeNode.children = childNodesResult;
    }

    return [treeNode];
  };

  const rootEl = document.body || document.documentElement;
  const children = rootEl ? visitNode(rootEl, false, undefined, false) : [];
  const tree: AriaTreeNode = {
    role: 'WebArea',
    name: title,
    children,
  };

  const docScrollEl =
    document.scrollingElement || document.documentElement || document.body;
  if (docScrollEl) {
    const docMetrics = getScrollMetrics(docScrollEl);
    if (
      docMetrics &&
      !scrollContainers.some((c) => c.ref === `${framePrefix}root`)
    ) {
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
