import type { ActionReceipt, ActuatorCommand } from '../../driver/types';
import { decodeBase64, decodeBase64Chunks } from '../../shared/base64';
import {
  classifyElementSensitivity,
  isContentEditableEl,
} from '../dom/sensitivity';
import {
  dispatchInputEvent,
  dispatchKeySequence,
  resetReactTracker,
  setNativeInputValue,
} from './events';
import { buildOutlineDiff, tryFocus } from './state';
import { type ElementStateSnapshot, failReceipt } from './types';

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export interface HandlerContext {
  ref: string;
  before: ElementStateSnapshot;
  beforeUrl: string;
  beforeActive: Element | null;
  finalizeObserver: () => boolean;
}

export function handleTypeText(
  targetEl: Element,
  command: Extract<ActuatorCommand, { kind: 'type_text' }>,
  ctx: HandlerContext,
): ActionReceipt {
  const tag = targetEl.tagName.toLowerCase();
  tryFocus(targetEl);
  const shouldClear = command.clear !== false;

  if (isContentEditableEl(targetEl)) {
    const prevText = targetEl.textContent || '';
    const selection =
      typeof getSelection === 'function' ? getSelection() : null;
    if (selection && typeof document.createRange === 'function') {
      const range = document.createRange();
      range.selectNodeContents(targetEl);
      if (!shouldClear) range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }

    if (shouldClear) targetEl.textContent = '';
    dispatchInputEvent(targetEl, 'beforeinput', command.text, 'insertText');

    let insertedViaExec = false;
    if (typeof document.execCommand === 'function') {
      try {
        insertedViaExec = document.execCommand(
          'insertText',
          false,
          command.text,
        );
      } catch {
        insertedViaExec = false;
      }
    }

    if (!insertedViaExec) {
      const expectedText = shouldClear
        ? command.text
        : `${prevText}${command.text}`;
      if ((targetEl.textContent || '') !== expectedText) {
        if (selection && selection.rangeCount > 0) {
          const r = selection.getRangeAt(0);
          r.deleteContents();
          r.insertNode(document.createTextNode(command.text));
        } else {
          targetEl.textContent = expectedText;
        }
      }
      dispatchInputEvent(targetEl, 'input', command.text, 'insertText');
    }

    if (command.pressEnter) dispatchKeySequence(targetEl, 'Enter');

    const actualText = targetEl.textContent || '';
    const domChanged = ctx.finalizeObserver();
    const diff = buildOutlineDiff(
      targetEl,
      ctx.before,
      ctx.beforeUrl,
      domChanged,
    );

    return {
      dispatched: true,
      effect: actualText !== prevText || domChanged ? 'changed' : 'none',
      postcondition: actualText.includes(command.text) ? 'met' : 'unmet',
      ref: ctx.ref,
      action: 'type_text',
      readbackText: classifyElementSensitivity(targetEl)
        ? actualText
          ? '[REDACTED]'
          : ''
        : actualText.slice(0, 500),
      outlineDiff: diff,
    };
  }

  if (tag !== 'input' && tag !== 'textarea') {
    ctx.finalizeObserver();
    return failReceipt(
      ctx.ref,
      'type_text',
      'UNSUPPORTED_TARGET',
      `Target <${tag}> does not accept text input.`,
    );
  }

  const inputEl = targetEl as HTMLInputElement | HTMLTextAreaElement;
  const prevRaw = inputEl.value || '';
  const nextRaw = shouldClear ? command.text : `${prevRaw}${command.text}`;

  dispatchInputEvent(inputEl, 'beforeinput', command.text, 'insertText');
  setNativeInputValue(inputEl, nextRaw);
  resetReactTracker(inputEl, prevRaw, nextRaw);
  dispatchInputEvent(inputEl, 'input', command.text, 'insertText');
  inputEl.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

  if (command.pressEnter) {
    const notPrevented = dispatchKeySequence(inputEl, 'Enter');
    if (notPrevented && inputEl.form) inputEl.form.requestSubmit?.();
  }

  const actualRaw = inputEl.value;
  const domChanged = ctx.finalizeObserver();
  const diff = buildOutlineDiff(
    targetEl,
    ctx.before,
    ctx.beforeUrl,
    domChanged,
  );

  return {
    dispatched: true,
    effect: actualRaw !== prevRaw || domChanged ? 'changed' : 'none',
    postcondition: actualRaw === nextRaw ? 'met' : 'unmet',
    ref: ctx.ref,
    action: 'type_text',
    readbackValue: classifyElementSensitivity(inputEl)
      ? actualRaw
        ? '[REDACTED]'
        : ''
      : actualRaw,
    outlineDiff: diff,
  };
}

export function handleSelectOption(
  targetEl: Element,
  command: Extract<ActuatorCommand, { kind: 'select_option' }>,
  ctx: HandlerContext,
): ActionReceipt {
  if (targetEl.tagName.toLowerCase() !== 'select') {
    ctx.finalizeObserver();
    return failReceipt(
      ctx.ref,
      'select_option',
      'UNSUPPORTED_TARGET',
      `Target <${targetEl.tagName.toLowerCase()}> is not a <select> element.`,
    );
  }

  const selectEl = targetEl as HTMLSelectElement;
  const prevValue = selectEl.value;
  const desiredValues =
    command.values ?? (command.value !== undefined ? [command.value] : []);

  let matched = false;
  if (desiredValues.length > 0) {
    for (const opt of Array.from(selectEl.options)) {
      const match = desiredValues.includes(opt.value);
      if (selectEl.multiple) {
        opt.selected = match;
        if (match) matched = true;
      } else if (match) {
        opt.selected = true;
        selectEl.value = opt.value;
        matched = true;
        break;
      }
    }
  } else if (command.label !== undefined) {
    for (const opt of Array.from(selectEl.options)) {
      if (
        opt.label === command.label ||
        opt.text.trim() === command.label.trim()
      ) {
        opt.selected = true;
        if (!selectEl.multiple) selectEl.value = opt.value;
        matched = true;
        break;
      }
    }
  }

  if (!matched) {
    ctx.finalizeObserver();
    return failReceipt(
      ctx.ref,
      'select_option',
      'UNSUPPORTED_TARGET',
      'Requested <option> value or label was not found.',
    );
  }

  resetReactTracker(selectEl, prevValue, selectEl.value);
  selectEl.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  selectEl.dispatchEvent(
    new Event('change', { bubbles: true, composed: true }),
  );

  const domChanged = ctx.finalizeObserver();
  const diff = buildOutlineDiff(
    targetEl,
    ctx.before,
    ctx.beforeUrl,
    domChanged,
  );
  const actualSelected = Array.from(selectEl.selectedOptions).map(
    (o) => o.value,
  );
  const postMet =
    desiredValues.length > 0
      ? desiredValues.every((v) => actualSelected.includes(v))
      : actualSelected.length > 0;

  return {
    dispatched: true,
    effect: selectEl.value !== prevValue || domChanged ? 'changed' : 'none',
    postcondition: postMet ? 'met' : 'unmet',
    ref: ctx.ref,
    action: 'select_option',
    readbackValue: selectEl.value,
    outlineDiff: diff,
  };
}

export function handleUploadFile(
  targetEl: Element,
  command: Extract<ActuatorCommand, { kind: 'upload_file' }>,
  ctx: HandlerContext,
): ActionReceipt {
  if (
    targetEl.tagName.toLowerCase() !== 'input' ||
    ((targetEl as HTMLInputElement).type || '').toLowerCase() !== 'file'
  ) {
    ctx.finalizeObserver();
    return failReceipt(
      ctx.ref,
      'upload_file',
      'UNSUPPORTED_TARGET',
      'upload_file requires an <input type="file"> target.',
    );
  }

  const inputEl = targetEl as HTMLInputElement;
  if (typeof DataTransfer !== 'function' || typeof File !== 'function') {
    ctx.finalizeObserver();
    return failReceipt(
      ctx.ref,
      'upload_file',
      'EXECUTION_FAILED',
      'DataTransfer/File API is unavailable in this frame.',
    );
  }

  const dt = new DataTransfer();
  let totalBytes = 0;

  for (const payload of command.files) {
    let bytes: Uint8Array<ArrayBuffer>;
    if (payload.chunksBase64 && payload.chunksBase64.length > 0) {
      bytes = decodeBase64Chunks(payload.chunksBase64);
    } else if (payload.bytesBase64 !== undefined) {
      bytes = decodeBase64(payload.bytesBase64);
    } else {
      bytes = new Uint8Array(new ArrayBuffer(0));
    }

    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_UPLOAD_BYTES) {
      ctx.finalizeObserver();
      return failReceipt(
        ctx.ref,
        'upload_file',
        'UPLOAD_TOO_LARGE',
        'Total upload size exceeds 25 MB limit.',
      );
    }

    dt.items.add(
      new File([bytes], payload.name, {
        type: payload.mimeType || 'application/octet-stream',
      }),
    );
  }

  const filesDesc = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'files',
  );
  if (filesDesc?.set) {
    filesDesc.set.call(inputEl, dt.files);
  } else {
    inputEl.files = dt.files;
  }

  inputEl.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  inputEl.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

  const actualCount = inputEl.files?.length ?? 0;
  const met = actualCount === command.files.length;
  const domChanged = ctx.finalizeObserver();
  const diff = buildOutlineDiff(
    targetEl,
    ctx.before,
    ctx.beforeUrl,
    domChanged,
  );

  return {
    dispatched: true,
    effect: met || domChanged ? 'changed' : 'none',
    postcondition: met ? 'met' : 'unmet',
    ref: ctx.ref,
    action: 'upload_file',
    readbackValue: `[${actualCount} file(s)]`,
    outlineDiff: diff,
  };
}
