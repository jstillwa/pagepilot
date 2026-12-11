import type { OutlineDiff } from '../../driver/types';
import { parseAriaBool } from '../dom/accessibility';
import {
  classifyElementSensitivity,
  isContentEditableEl,
} from '../dom/sensitivity';
import type { ElementStateSnapshot } from './types';

export function tryFocus(el: Element): void {
  try {
    (el as HTMLElement).focus?.();
  } catch {
    // Non-focusable or detached target.
  }
}

export function readElementName(el: Element): string {
  if (classifyElementSensitivity(el)) {
    return '';
  }
  const aria = el.getAttribute('aria-label');
  if (aria?.trim()) return aria.trim().slice(0, 160);
  const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
  if (text) return text.slice(0, 160);
  if (el.tagName.toLowerCase() === 'input') {
    return (
      el.getAttribute('placeholder') ||
      (el as HTMLInputElement).value ||
      ''
    ).slice(0, 160);
  }
  return '';
}

export function readSafeValue(el: Element): string | undefined {
  const tag = el.tagName.toLowerCase();
  if (tag === 'input') {
    const input = el as HTMLInputElement;
    if (input.type === 'file') {
      return `[${input.files?.length ?? 0} file(s)]`;
    }
    if (classifyElementSensitivity(el)) return input.value ? '[REDACTED]' : '';
    return input.value;
  }
  if (tag === 'textarea') {
    const ta = el as HTMLTextAreaElement;
    if (classifyElementSensitivity(el)) return ta.value ? '[REDACTED]' : '';
    return ta.value;
  }
  if (tag === 'select') {
    return (el as HTMLSelectElement).value;
  }
  if (isContentEditableEl(el)) {
    const rawText = el.textContent || '';
    if (classifyElementSensitivity(el)) return rawText ? '[REDACTED]' : '';
    return rawText.slice(0, 500);
  }
  return undefined;
}

export function readChecked(el: Element): boolean | 'mixed' | undefined {
  const aria = el.getAttribute('aria-checked');
  if (aria === 'mixed') return 'mixed';
  const parsed = parseAriaBool(aria);
  if (parsed !== undefined) return parsed;
  if (
    el.tagName.toLowerCase() === 'input' &&
    ((el as HTMLInputElement).type === 'checkbox' ||
      (el as HTMLInputElement).type === 'radio')
  ) {
    return (el as HTMLInputElement).checked;
  }
  return undefined;
}

export function readDisabled(el: Element): boolean | undefined {
  if ((el as HTMLButtonElement).disabled === true) return true;
  if (el.getAttribute('aria-disabled') === 'true') return true;
  return undefined;
}

export function readElementState(el: Element): ElementStateSnapshot {
  return {
    name: readElementName(el),
    value: readSafeValue(el),
    disabled: readDisabled(el),
    checked: readChecked(el),
    expanded: parseAriaBool(el.getAttribute('aria-expanded')),
  };
}

export function buildOutlineDiff(
  el: Element,
  before: ElementStateSnapshot,
  beforeUrl: string,
  domChanged: boolean,
): OutlineDiff {
  const after = readElementState(el);
  const afterUrl = typeof location !== 'undefined' ? location.href : '';
  return {
    tag: el.tagName.toLowerCase(),
    role: el.getAttribute('role') || el.tagName.toLowerCase(),
    beforeName: before.name,
    afterName: after.name,
    beforeValue: before.value,
    afterValue: after.value,
    beforeDisabled: before.disabled,
    afterDisabled: after.disabled,
    beforeChecked: before.checked,
    afterChecked: after.checked,
    beforeExpanded: before.expanded,
    afterExpanded: after.expanded,
    domChanged,
    urlChanged: afterUrl !== beforeUrl,
  };
}
