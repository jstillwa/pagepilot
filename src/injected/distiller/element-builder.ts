import type {
  DistilledElement,
  Rect,
  ScrollMetrics,
  SelectOptionInfo,
} from '../../driver/types';
import {
  isSecretFieldName,
  type SensitiveRectReason,
} from '../../safety/secret-patterns';
import {
  collectVisibleText,
  getAccessibleName,
  parseAriaBool,
} from '../dom/accessibility';
import { isContentEditableEl } from '../dom/sensitivity';
import { computeRecordFingerprint, readVirtualizationHints } from './metrics';

export interface ElementBuildInput {
  el: Element;
  frameId: number;
  tag: string;
  role: string;
  assignedRef: string;
  rect: Rect;
  inShadowDom: boolean;
  shadowMode: 'open' | 'closed' | undefined;
  isPointerRoot: boolean;
  isFileInput: boolean;
  includeHidden: boolean;
  scrollMetrics: ScrollMetrics | null;
  sensitiveReason: SensitiveRectReason | null;
}

export interface FileInputEntry {
  ref: string;
  name: string;
  accept?: string;
  multiple?: boolean;
}

function extractElementValue(
  el: Element,
  tag: string,
  sensitiveReason: SensitiveRectReason | null,
  includeHidden: boolean,
): string | undefined {
  if (sensitiveReason) {
    if (tag === 'input' && (el as HTMLInputElement).value) {
      return '[REDACTED]';
    }
    if (
      tag === 'textarea' &&
      ((el as HTMLTextAreaElement).value || (el.textContent || '').trim())
    ) {
      return '[REDACTED]';
    }
    if (isContentEditableEl(el) && (el.textContent || '').trim()) {
      return '[REDACTED]';
    }
    return undefined;
  }

  if (tag === 'input') {
    const input = el as HTMLInputElement;
    if (input.type !== 'checkbox' && input.type !== 'radio' && input.value) {
      return input.value.slice(0, 200);
    }
    return undefined;
  }
  if (tag === 'textarea') {
    const ta = el as HTMLTextAreaElement;
    return ta.value ? ta.value.slice(0, 200) : undefined;
  }
  if (tag === 'select') {
    return (el as HTMLSelectElement).value;
  }
  if (isContentEditableEl(el)) {
    return collectVisibleText(el, includeHidden).trim().slice(0, 200);
  }
  return undefined;
}

function extractCheckedState(
  el: Element,
  tag: string,
): boolean | 'mixed' | undefined {
  const ariaChecked = el.getAttribute('aria-checked');
  if (ariaChecked === 'mixed') return 'mixed';
  const parsed = parseAriaBool(ariaChecked);
  if (parsed !== undefined) return parsed;
  if (
    tag === 'input' &&
    ((el as HTMLInputElement).type === 'checkbox' ||
      (el as HTMLInputElement).type === 'radio')
  ) {
    return (el as HTMLInputElement).checked;
  }
  return undefined;
}

export function buildDistilledElement(
  input: ElementBuildInput,
  scrollContainers: Array<{ ref: string; metrics: ScrollMetrics }>,
  fileInputs: FileInputEntry[],
): DistilledElement {
  const {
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
  } = input;

  const name = sensitiveReason ? '' : getAccessibleName(el, includeHidden);
  const owningForm = el.closest?.('form') as HTMLFormElement | null;
  const formAction = owningForm?.getAttribute('action') || undefined;
  const formMethod = owningForm?.getAttribute('method') || undefined;

  const value = extractElementValue(el, tag, sensitiveReason, includeHidden);
  const checked = extractCheckedState(el, tag);
  const expanded = parseAriaBool(el.getAttribute('aria-expanded'));
  const selected =
    parseAriaBool(el.getAttribute('aria-selected')) ??
    (tag === 'option' ? (el as HTMLOptionElement).selected : undefined);
  const disabled =
    (el as HTMLButtonElement).disabled === true ||
    el.getAttribute('aria-disabled') === 'true';
  const required =
    (el as HTMLInputElement).required === true ||
    el.getAttribute('aria-required') === 'true';
  const readonly =
    (el as HTMLInputElement).readOnly === true ||
    el.getAttribute('aria-readonly') === 'true';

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
    recordFingerprint: computeRecordFingerprint(el, includeHidden),
  };

  if (value !== undefined) distilled.value = value;
  if (!sensitiveReason && (tag === 'input' || tag === 'textarea')) {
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
    const fileInput = el as HTMLInputElement;
    if (fileInput.accept) distilled.accept = fileInput.accept;
    if (fileInput.multiple) distilled.multiple = true;
    const rawFileLabel = getAccessibleName(el, includeHidden);
    const rawFileName = rawFileLabel || fileInput.name || 'file';
    fileInputs.push({
      ref: assignedRef,
      name: isSecretFieldName(rawFileName) ? 'file' : rawFileName,
      accept: fileInput.accept || undefined,
      multiple: fileInput.multiple || undefined,
    });
  }
  if (isContentEditableEl(el)) distilled.contentEditable = true;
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

  return distilled;
}
