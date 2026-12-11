import type { ActionReceipt, ActuatorCommand } from '../../driver/types';
import { getErrorMessage } from '../../shared/errors';
import { isElementActionableVisible } from '../dom/accessibility';
import { resolveElementRef } from '../dom/ref-store';
import { createDomObserver } from './events';
import { handleClick, handlePressKey, handleScroll } from './handlers';
import {
  handleSelectOption,
  handleTypeText,
  handleUploadFile,
} from './input-handlers';
import { readDisabled, readElementState } from './state';
import { failReceipt } from './types';

export function actuateInFrame(command: ActuatorCommand): ActionReceipt {
  const action = command.kind;
  const ref = 'ref' in command && command.ref ? command.ref : 'document';

  let targetEl: Element | null = null;
  if ('ref' in command && command.ref) {
    targetEl = resolveElementRef(command.ref);
    if (!targetEl) {
      return failReceipt(
        ref,
        action,
        'REF_NOT_FOUND',
        `Element ref "${command.ref}" was not found or is disconnected from the DOM.`,
      );
    }
  } else if (action === 'scroll') {
    targetEl =
      document.scrollingElement || document.documentElement || document.body;
  } else if (action === 'press_key') {
    targetEl =
      document.activeElement || document.body || document.documentElement;
  }

  if (!targetEl) {
    return failReceipt(
      ref,
      action,
      'REF_NOT_FOUND',
      'No target element available for action.',
    );
  }

  if (action !== 'scroll' && readDisabled(targetEl)) {
    return failReceipt(
      ref,
      action,
      'ELEMENT_DISABLED',
      `Element "${ref}" is disabled.`,
    );
  }

  if (
    action !== 'scroll' &&
    action !== 'upload_file' &&
    !isElementActionableVisible(targetEl)
  ) {
    return failReceipt(
      ref,
      action,
      'ELEMENT_NOT_VISIBLE',
      `Element "${ref}" is hidden.`,
    );
  }

  try {
    targetEl.scrollIntoView?.({
      block: 'center',
      inline: 'center',
      behavior: 'instant',
    });
  } catch {
    // Some environments reject options object on scrollIntoView.
  }

  const before = readElementState(targetEl);
  const beforeUrl = typeof location !== 'undefined' ? location.href : '';
  const beforeActive = document.activeElement;
  const finalizeObserver = createDomObserver(targetEl);
  const ctx = { ref, before, beforeUrl, beforeActive, finalizeObserver };

  try {
    switch (command.kind) {
      case 'click':
        return handleClick(targetEl, command, ctx);
      case 'type_text':
        return handleTypeText(targetEl, command, ctx);
      case 'select_option':
        return handleSelectOption(targetEl, command, ctx);
      case 'scroll':
        return handleScroll(targetEl, command, ctx);
      case 'press_key':
        return handlePressKey(targetEl, command, ctx);
      case 'upload_file':
        return handleUploadFile(targetEl, command, ctx);
    }
  } catch (err) {
    finalizeObserver();
    return failReceipt(ref, action, 'EXECUTION_FAILED', getErrorMessage(err));
  }
}
