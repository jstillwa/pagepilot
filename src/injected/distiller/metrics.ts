import type { ScrollMetrics, VirtualizationHints } from '../../driver/types';
import { collectVisibleText, getStyle } from '../dom/accessibility';
import { isContentEditableEl } from '../dom/sensitivity';

const TAG_IMPLICIT_ROLES = new Map<string, string>([
  ['article', 'article'],
  ['aside', 'complementary'],
  ['button', 'button'],
  ['summary', 'button'],
  ['details', 'group'],
  ['dialog', 'dialog'],
  ['footer', 'contentinfo'],
  ['form', 'form'],
  ['h1', 'heading'],
  ['h2', 'heading'],
  ['h3', 'heading'],
  ['h4', 'heading'],
  ['h5', 'heading'],
  ['h6', 'heading'],
  ['header', 'banner'],
  ['li', 'listitem'],
  ['main', 'main'],
  ['nav', 'navigation'],
  ['ol', 'list'],
  ['ul', 'list'],
  ['option', 'option'],
  ['table', 'table'],
  ['td', 'cell'],
  ['textarea', 'textbox'],
  ['th', 'columnheader'],
  ['tr', 'row'],
]);

const INPUT_TYPE_ROLES = new Map<string, string>([
  ['button', 'button'],
  ['submit', 'button'],
  ['reset', 'button'],
  ['image', 'button'],
  ['file', 'button'],
  ['checkbox', 'checkbox'],
  ['radio', 'radio'],
  ['range', 'slider'],
  ['number', 'spinbutton'],
  ['search', 'searchbox'],
]);

export const INTERACTIVE_ROLES = new Set([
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

export const SEMANTIC_CONTAINER_ROLES = new Set([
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

export function getImplicitRole(el: Element): string {
  const explicit = (el.getAttribute('role') || '').trim().split(/\s+/)[0];
  if (explicit) return explicit;

  const tag = el.tagName.toLowerCase();
  const mapped = TAG_IMPLICIT_ROLES.get(tag);
  if (mapped) return mapped;

  if (tag === 'a' || tag === 'area') {
    return el.hasAttribute('href') ? 'link' : 'generic';
  }
  if (tag === 'img') {
    return el.getAttribute('alt') === '' ? 'presentation' : 'img';
  }
  if (tag === 'input') {
    const type = ((el as HTMLInputElement).type || 'text').toLowerCase();
    return (
      INPUT_TYPE_ROLES.get(type) ??
      (el.hasAttribute('list') ? 'combobox' : 'textbox')
    );
  }
  if (tag === 'select') {
    const select = el as HTMLSelectElement;
    return select.multiple || select.size > 1 ? 'listbox' : 'combobox';
  }
  return isContentEditableEl(el) ? 'textbox' : 'generic';
}

export function isNativeInteractive(el: Element, role: string): boolean {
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
  if (isContentEditableEl(el)) return true;
  const tabIndex = el.getAttribute('tabindex');
  return tabIndex !== null && tabIndex !== '-1';
}

export function hasCursorPointer(el: Element): boolean {
  return getStyle(el)?.cursor === 'pointer';
}

export function getScrollMetrics(el: Element): ScrollMetrics | null {
  const style = getStyle(el);
  if (style?.display === 'inline') return null;

  // Gecko reports non-zero scrollHeight/scrollWidth on zero-client-box elements.
  const clientHeight = el.clientHeight || 0;
  const clientWidth = el.clientWidth || 0;
  if (clientHeight === 0 && clientWidth === 0) return null;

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
  const scrollWidth = el.scrollWidth || 0;
  const canScrollY = clientHeight > 0 && scrollHeight > clientHeight + 1;
  const canScrollX = clientWidth > 0 && scrollWidth > clientWidth + 1;

  if (!isScrollStyled && !(canScrollY || canScrollX)) {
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
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function computeRecordFingerprint(
  el: Element,
  includeHidden = false,
): string {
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
  const scopeText = collectVisibleText(scopeEl, includeHidden)
    .trim()
    .slice(0, 300);
  return fnv1aHex(`${scopeTag}|${scopeRole}|${scopeText}`);
}

export function readVirtualizationHints(
  el: Element,
): VirtualizationHints | undefined {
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
}
