import type {
  ActionReceipt,
  ActuatorCommand,
  OutlineDiff,
} from '../driver/types';

interface RefStoreHost {
  __byokElementRefs?: Map<string, Element>;
}

/**
 * Self-contained pure-JS DOM actuator designed for injection via MV3
 * scripting.executeScript({ func: actuateInFrame, args: [command] }).
 *
 * All helpers are nested so Function.prototype.toString() serializes cleanly.
 */
export function actuateInFrame(command: ActuatorCommand): ActionReceipt {
  const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
  const action = command.kind;
  const ref = 'ref' in command && command.ref ? command.ref : 'document';

  const SENSITIVE_NAME_RE =
    /\b(pass(word|wd|code|phrase)?|secret|token|api[_-]?key|auth|otp|pin|cvv|cvc|csc|card[_-]?(number|num)|ccnum|ssn|social[_-]?security)\b/i;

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

  const isSensitiveEl = (el: Element | null): boolean => {
    if (!el) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      const input = el as HTMLInputElement;
      const type = (input.type || 'text').toLowerCase();
      if (type === 'password' || type === 'hidden' || type === 'file') {
        return true;
      }
      const ac = (input.getAttribute('autocomplete') || '').toLowerCase();
      if (
        ac.startsWith('cc-') ||
        ac === 'one-time-code' ||
        ac.endsWith('-password')
      ) {
        return true;
      }
      const descriptors = [
        input.name,
        input.id,
        input.getAttribute('aria-label') || '',
        input.placeholder || '',
      ].join(' ');
      if (SENSITIVE_NAME_RE.test(descriptors)) return true;
      if (input.value && isLuhnValid(input.value)) return true;
    }
    if (tag === 'textarea') {
      const ta = el as HTMLTextAreaElement;
      const descriptors = [
        ta.name,
        ta.id,
        ta.getAttribute('aria-label') || '',
      ].join(' ');
      if (SENSITIVE_NAME_RE.test(descriptors)) return true;
      if (ta.value && isLuhnValid(ta.value)) return true;
    }
    const ce = el.getAttribute('contenteditable');
    if (ce === '' || ce === 'true' || (el as HTMLElement).isContentEditable) {
      const descriptors = [
        el.getAttribute('name') || '',
        el.id,
        el.getAttribute('aria-label') || '',
      ].join(' ');
      if (SENSITIVE_NAME_RE.test(descriptors)) return true;
      if (el.textContent && isLuhnValid(el.textContent)) return true;
    }
    return false;
  };

  const readElementName = (el: Element): string => {
    const aria = el.getAttribute('aria-label');
    if (aria?.trim()) return aria.trim().slice(0, 160);
    if (isSensitiveEl(el)) {
      return (el.getAttribute('placeholder') || '').slice(0, 160);
    }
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
  };

  const readSafeValue = (el: Element): string | undefined => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      const input = el as HTMLInputElement;
      if (input.type === 'file') {
        const count = input.files?.length ?? 0;
        return `[${count} file(s)]`;
      }
      if (isSensitiveEl(el)) return input.value ? '[REDACTED]' : '';
      return input.value;
    }
    if (tag === 'textarea') {
      const ta = el as HTMLTextAreaElement;
      if (isSensitiveEl(el)) return ta.value ? '[REDACTED]' : '';
      return ta.value;
    }
    if (tag === 'select') {
      return (el as HTMLSelectElement).value;
    }
    if (
      (el as HTMLElement).isContentEditable ||
      el.getAttribute('contenteditable') === 'true' ||
      el.getAttribute('contenteditable') === ''
    ) {
      const rawText = el.textContent || '';
      if (isSensitiveEl(el)) return rawText ? '[REDACTED]' : '';
      return rawText.slice(0, 500);
    }
    return undefined;
  };

  const readChecked = (el: Element): boolean | 'mixed' | undefined => {
    const aria = el.getAttribute('aria-checked');
    if (aria === 'mixed') return 'mixed';
    if (aria === 'true') return true;
    if (aria === 'false') return false;
    if (
      el.tagName.toLowerCase() === 'input' &&
      ((el as HTMLInputElement).type === 'checkbox' ||
        (el as HTMLInputElement).type === 'radio')
    ) {
      return (el as HTMLInputElement).checked;
    }
    return undefined;
  };

  const readExpanded = (el: Element): boolean | undefined => {
    const aria = el.getAttribute('aria-expanded');
    if (aria === 'true') return true;
    if (aria === 'false') return false;
    return undefined;
  };

  const readDisabled = (el: Element): boolean | undefined => {
    if ((el as HTMLButtonElement).disabled === true) return true;
    if (el.getAttribute('aria-disabled') === 'true') return true;
    return undefined;
  };

  const getRole = (el: Element): string => {
    return el.getAttribute('role') || el.tagName.toLowerCase();
  };

  const host = globalThis as unknown as RefStoreHost;
  const refStore = host.__byokElementRefs;

  let targetEl: Element | null = null;
  if ('ref' in command && command.ref) {
    const stored = refStore?.get(command.ref) ?? null;
    if (!stored?.isConnected) {
      return {
        dispatched: false,
        effect: 'none',
        postcondition: 'unmet',
        ref,
        action,
        errorCode: 'REF_NOT_FOUND',
        errorMessage: `Element ref "${command.ref}" was not found or is disconnected from the DOM.`,
      };
    }
    targetEl = stored;
  } else if (action === 'scroll') {
    targetEl =
      document.scrollingElement || document.documentElement || document.body;
  } else if (action === 'press_key') {
    targetEl =
      document.activeElement || document.body || document.documentElement;
  }

  if (!targetEl) {
    return {
      dispatched: false,
      effect: 'none',
      postcondition: 'unmet',
      ref,
      action,
      errorCode: 'REF_NOT_FOUND',
      errorMessage: 'No target element available for action.',
    };
  }

  if (action !== 'scroll' && readDisabled(targetEl)) {
    return {
      dispatched: false,
      effect: 'none',
      postcondition: 'unmet',
      ref,
      action,
      errorCode: 'ELEMENT_DISABLED',
      errorMessage: `Element "${ref}" is disabled.`,
    };
  }

  if (action !== 'scroll' && action !== 'upload_file') {
    if (targetEl.hasAttribute('hidden')) {
      return {
        dispatched: false,
        effect: 'none',
        postcondition: 'unmet',
        ref,
        action,
        errorCode: 'ELEMENT_NOT_VISIBLE',
        errorMessage: `Element "${ref}" is hidden.`,
      };
    }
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

  const beforeName = readElementName(targetEl);
  const beforeValue = readSafeValue(targetEl);
  const beforeDisabled = readDisabled(targetEl);
  const beforeChecked = readChecked(targetEl);
  const beforeExpanded = readExpanded(targetEl);
  const beforeUrl = typeof location !== 'undefined' ? location.href : '';
  const beforeActive = document.activeElement;

  let domMutated = false;
  let observer: MutationObserver | null = null;
  if (typeof MutationObserver === 'function' && document.documentElement) {
    observer = new MutationObserver((records) => {
      if (records.length > 0) {
        domMutated = true;
      }
    });
    const observerOpts: MutationObserverInit = {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    };
    observer.observe(document.documentElement, observerOpts);
    const rootNode = targetEl.getRootNode?.();
    if (
      rootNode &&
      rootNode !== document &&
      rootNode !== document.documentElement
    ) {
      observer.observe(rootNode, observerOpts);
    }
  }

  const finalizeObserver = (): boolean => {
    if (!observer) return domMutated;
    const pending = observer.takeRecords();
    if (pending.length > 0) domMutated = true;
    observer.disconnect();
    return domMutated;
  };

  const resetReactTracker = (
    el: Element,
    prevValue: string,
    nextValue: string,
  ) => {
    const tracker = (
      el as unknown as {
        _valueTracker?: {
          setValue?: (v: string) => void;
          getValue?: () => string;
        };
      }
    )._valueTracker;
    if (tracker && typeof tracker.setValue === 'function') {
      tracker.setValue(prevValue === nextValue ? '' : prevValue);
    }
  };

  const setNativeInputValue = (
    el: HTMLInputElement | HTMLTextAreaElement,
    nextValue: string,
  ) => {
    const proto =
      el.tagName.toLowerCase() === 'textarea'
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor?.set) {
      descriptor.set.call(el, nextValue);
    } else {
      el.value = nextValue;
    }
  };

  const dispatchInputEvent = (
    el: Element,
    type: 'beforeinput' | 'input',
    data: string | null,
    inputType = 'insertText',
  ) => {
    if (typeof InputEvent === 'function') {
      try {
        el.dispatchEvent(
          new InputEvent(type, {
            bubbles: true,
            cancelable: type === 'beforeinput',
            composed: true,
            data,
            inputType,
          }),
        );
        return;
      } catch {
        // Fallback below if InputEvent constructor throws.
      }
    }
    el.dispatchEvent(
      new Event(type, {
        bubbles: true,
        cancelable: type === 'beforeinput',
        composed: true,
      }),
    );
  };

  const dispatchKeySequence = (
    el: Element,
    key: string,
    code?: string,
    modifiers?: {
      ctrl?: boolean;
      alt?: boolean;
      shift?: boolean;
      meta?: boolean;
    },
  ): boolean => {
    const init: KeyboardEventInit = {
      key,
      code:
        code ||
        (key === 'Enter'
          ? 'Enter'
          : key.length === 1
            ? `Key${key.toUpperCase()}`
            : key),
      bubbles: true,
      cancelable: true,
      composed: true,
      ctrlKey: Boolean(modifiers?.ctrl),
      altKey: Boolean(modifiers?.alt),
      shiftKey: Boolean(modifiers?.shift),
      metaKey: Boolean(modifiers?.meta),
    };
    const kdOk = el.dispatchEvent(new KeyboardEvent('keydown', init));
    if (key.length === 1 || key === 'Enter') {
      el.dispatchEvent(new KeyboardEvent('keypress', init));
    }
    el.dispatchEvent(new KeyboardEvent('keyup', init));
    return kdOk;
  };

  const hitTestDeepElement = (x: number, y: number): Element | null => {
    if (typeof document.elementFromPoint !== 'function') return null;
    let current = document.elementFromPoint(x, y);
    let depth = 0;
    while (current && depth < 12) {
      depth += 1;
      const chromeObj = (
        globalThis as unknown as {
          chrome?: {
            dom?: {
              openOrClosedShadowRoot?: (e: Element) => ShadowRoot | null;
            };
          };
        }
      ).chrome;
      const sr =
        chromeObj?.dom?.openOrClosedShadowRoot?.(current) ??
        (current as unknown as { openOrClosedShadowRoot?: ShadowRoot | null })
          .openOrClosedShadowRoot ??
        current.shadowRoot;
      if (!sr || typeof sr.elementFromPoint !== 'function') break;
      const inner = sr.elementFromPoint(x, y);
      if (!inner || inner === current) break;
      current = inner;
    }
    return current;
  };

  const decodeBase64ToBytes = (b64: string): Uint8Array<ArrayBuffer> => {
    const clean = b64.includes(',') ? b64.slice(b64.indexOf(',') + 1) : b64;
    const bin = atob(clean);
    const out = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  };

  const buildOutlineDiff = (domChanged: boolean): OutlineDiff => {
    const afterName = readElementName(targetEl);
    const afterValue = readSafeValue(targetEl);
    const afterDisabled = readDisabled(targetEl);
    const afterChecked = readChecked(targetEl);
    const afterExpanded = readExpanded(targetEl);
    const afterUrl = typeof location !== 'undefined' ? location.href : '';
    return {
      tag: targetEl.tagName.toLowerCase(),
      role: getRole(targetEl),
      beforeName,
      afterName,
      beforeValue,
      afterValue,
      beforeDisabled,
      afterDisabled,
      beforeChecked,
      afterChecked,
      beforeExpanded,
      afterExpanded,
      domChanged,
      urlChanged: afterUrl !== beforeUrl,
    };
  };

  try {
    switch (command.kind) {
      case 'click': {
        try {
          (targetEl as HTMLElement).focus?.();
        } catch {
          // Non-focusable target.
        }

        const rect = targetEl.getBoundingClientRect?.() ?? {
          left: 0,
          top: 0,
          width: 0,
          height: 0,
        };
        const clientX = rect.left + rect.width / 2;
        const clientY = rect.top + rect.height / 2;
        const buttonNum =
          command.button === 'right' ? 2 : command.button === 'middle' ? 1 : 0;

        const hit = hitTestDeepElement(clientX, clientY);
        const dispatchTarget = hit && targetEl.contains(hit) ? hit : targetEl;

        const pointerInit = {
          bubbles: true,
          cancelable: true,
          composed: true,
          clientX,
          clientY,
          button: buttonNum,
        };

        if (typeof PointerEvent === 'function') {
          dispatchTarget.dispatchEvent(
            new PointerEvent('pointerdown', pointerInit),
          );
        }
        dispatchTarget.dispatchEvent(new MouseEvent('mousedown', pointerInit));
        if (typeof PointerEvent === 'function') {
          dispatchTarget.dispatchEvent(
            new PointerEvent('pointerup', pointerInit),
          );
        }
        dispatchTarget.dispatchEvent(new MouseEvent('mouseup', pointerInit));

        if (typeof (dispatchTarget as HTMLElement).click === 'function') {
          (dispatchTarget as HTMLElement).click();
        } else {
          dispatchTarget.dispatchEvent(new MouseEvent('click', pointerInit));
        }

        if (command.clickCount === 2) {
          dispatchTarget.dispatchEvent(new MouseEvent('dblclick', pointerInit));
        }

        const domChanged = finalizeObserver();
        const diff = buildOutlineDiff(domChanged);
        const stateChanged =
          domChanged ||
          diff.urlChanged ||
          diff.beforeChecked !== diff.afterChecked ||
          diff.beforeExpanded !== diff.afterExpanded ||
          diff.beforeValue !== diff.afterValue ||
          diff.beforeName !== diff.afterName;

        return {
          dispatched: true,
          effect: stateChanged ? 'changed' : 'none',
          postcondition: stateChanged ? 'met' : 'unmet',
          ref,
          action,
          readbackValue: diff.afterValue,
          readbackText: isSensitiveEl(targetEl)
            ? undefined
            : diff.afterName || undefined,
          outlineDiff: diff,
        };
      }

      case 'type_text': {
        const tag = targetEl.tagName.toLowerCase();
        const isCE =
          (targetEl as HTMLElement).isContentEditable ||
          targetEl.getAttribute('contenteditable') === 'true' ||
          targetEl.getAttribute('contenteditable') === '';

        try {
          (targetEl as HTMLElement).focus?.();
        } catch {
          // Ignore focus failures on detached/virtual nodes.
        }

        const shouldClear = command.clear !== false;

        if (isCE) {
          const prevText = targetEl.textContent || '';
          const selection =
            typeof getSelection === 'function' ? getSelection() : null;
          if (selection && typeof document.createRange === 'function') {
            const range = document.createRange();
            range.selectNodeContents(targetEl);
            if (!shouldClear) {
              range.collapse(false);
            }
            selection.removeAllRanges();
            selection.addRange(range);
          }

          if (shouldClear) {
            targetEl.textContent = '';
          }

          dispatchInputEvent(
            targetEl,
            'beforeinput',
            command.text,
            'insertText',
          );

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

          if (command.pressEnter) {
            dispatchKeySequence(targetEl, 'Enter');
          }

          const actualText = targetEl.textContent || '';
          const expected = shouldClear
            ? command.text
            : `${prevText}${command.text}`;
          const met =
            actualText === expected || actualText.includes(command.text);
          const domChanged = finalizeObserver();
          const diff = buildOutlineDiff(domChanged);
          const changed = actualText !== prevText || domChanged;

          return {
            dispatched: true,
            effect: changed ? 'changed' : 'none',
            postcondition: met ? 'met' : 'unmet',
            ref,
            action,
            readbackText: isSensitiveEl(targetEl)
              ? actualText
                ? '[REDACTED]'
                : ''
              : actualText.slice(0, 500),
            outlineDiff: diff,
          };
        }

        if (tag !== 'input' && tag !== 'textarea') {
          finalizeObserver();
          return {
            dispatched: false,
            effect: 'none',
            postcondition: 'unmet',
            ref,
            action,
            errorCode: 'UNSUPPORTED_TARGET',
            errorMessage: `Target <${tag}> does not accept text input.`,
          };
        }

        const inputEl = targetEl as HTMLInputElement | HTMLTextAreaElement;
        const prevRaw = inputEl.value || '';
        const nextRaw = shouldClear
          ? command.text
          : `${prevRaw}${command.text}`;

        dispatchInputEvent(inputEl, 'beforeinput', command.text, 'insertText');
        setNativeInputValue(inputEl, nextRaw);
        resetReactTracker(inputEl, prevRaw, nextRaw);
        dispatchInputEvent(inputEl, 'input', command.text, 'insertText');
        inputEl.dispatchEvent(
          new Event('change', { bubbles: true, composed: true }),
        );

        if (command.pressEnter) {
          const notPrevented = dispatchKeySequence(inputEl, 'Enter');
          if (notPrevented && inputEl.form) {
            inputEl.form.requestSubmit?.();
          }
        }

        const actualRaw = inputEl.value;
        const met = actualRaw === nextRaw;
        const domChanged = finalizeObserver();
        const diff = buildOutlineDiff(domChanged);

        return {
          dispatched: true,
          effect: actualRaw !== prevRaw || domChanged ? 'changed' : 'none',
          postcondition: met ? 'met' : 'unmet',
          ref,
          action,
          readbackValue: isSensitiveEl(inputEl)
            ? actualRaw
              ? '[REDACTED]'
              : ''
            : actualRaw,
          outlineDiff: diff,
        };
      }

      case 'select_option': {
        if (targetEl.tagName.toLowerCase() !== 'select') {
          finalizeObserver();
          return {
            dispatched: false,
            effect: 'none',
            postcondition: 'unmet',
            ref,
            action,
            errorCode: 'UNSUPPORTED_TARGET',
            errorMessage: `Target <${targetEl.tagName.toLowerCase()}> is not a <select> element.`,
          };
        }

        const selectEl = targetEl as HTMLSelectElement;
        const prevValue = selectEl.value;
        const desiredValues = command.values
          ? command.values
          : command.value !== undefined
            ? [command.value]
            : [];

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
              if (!selectEl.multiple) {
                selectEl.value = opt.value;
              }
              matched = true;
              break;
            }
          }
        }

        if (!matched) {
          finalizeObserver();
          return {
            dispatched: false,
            effect: 'none',
            postcondition: 'unmet',
            ref,
            action,
            errorCode: 'UNSUPPORTED_TARGET',
            errorMessage: 'Requested <option> value or label was not found.',
          };
        }

        resetReactTracker(selectEl, prevValue, selectEl.value);
        selectEl.dispatchEvent(
          new Event('input', { bubbles: true, composed: true }),
        );
        selectEl.dispatchEvent(
          new Event('change', { bubbles: true, composed: true }),
        );

        const domChanged = finalizeObserver();
        const diff = buildOutlineDiff(domChanged);
        const actualSelected = Array.from(selectEl.selectedOptions).map(
          (o) => o.value,
        );
        const postMet =
          desiredValues.length > 0
            ? desiredValues.every((v) => actualSelected.includes(v))
            : actualSelected.length > 0;

        return {
          dispatched: true,
          effect:
            selectEl.value !== prevValue || domChanged ? 'changed' : 'none',
          postcondition: postMet ? 'met' : 'unmet',
          ref,
          action,
          readbackValue: selectEl.value,
          outlineDiff: diff,
        };
      }

      case 'scroll': {
        const defaultAmount = command.amount ?? 400;
        let dx = command.deltaX ?? 0;
        let dy = command.deltaY ?? 0;
        if (command.direction === 'down') dy = defaultAmount;
        else if (command.direction === 'up') dy = -defaultAmount;
        else if (command.direction === 'right') dx = defaultAmount;
        else if (command.direction === 'left') dx = -defaultAmount;

        const beforeTop = targetEl.scrollTop || 0;
        const beforeLeft = targetEl.scrollLeft || 0;

        if (typeof WheelEvent === 'function') {
          targetEl.dispatchEvent(
            new WheelEvent('wheel', {
              bubbles: true,
              cancelable: true,
              composed: true,
              deltaX: dx,
              deltaY: dy,
            }),
          );
        }

        const maxTop = Math.max(
          0,
          (targetEl.scrollHeight || 0) - (targetEl.clientHeight || 0),
        );
        const maxLeft = Math.max(
          0,
          (targetEl.scrollWidth || 0) - (targetEl.clientWidth || 0),
        );

        const nextTop =
          maxTop > 0
            ? Math.min(maxTop, Math.max(0, beforeTop + dy))
            : Math.max(0, beforeTop + dy);
        const nextLeft =
          maxLeft > 0
            ? Math.min(maxLeft, Math.max(0, beforeLeft + dx))
            : Math.max(0, beforeLeft + dx);

        targetEl.scrollTop = nextTop;
        targetEl.scrollLeft = nextLeft;
        targetEl.dispatchEvent(
          new Event('scroll', { bubbles: false, composed: true }),
        );

        const afterTop = targetEl.scrollTop || 0;
        const afterLeft = targetEl.scrollLeft || 0;
        const moved = afterTop !== beforeTop || afterLeft !== beforeLeft;
        const domChanged = finalizeObserver();
        const diff = buildOutlineDiff(domChanged);

        return {
          dispatched: true,
          effect: moved || domChanged ? 'changed' : 'none',
          postcondition: moved ? 'met' : 'unmet',
          ref,
          action,
          scrollPosition: { scrollTop: afterTop, scrollLeft: afterLeft },
          outlineDiff: diff,
        };
      }

      case 'press_key': {
        if (command.ref) {
          try {
            (targetEl as HTMLElement).focus?.();
          } catch {
            // Ignore focus error.
          }
        }
        dispatchKeySequence(
          targetEl,
          command.key,
          command.code,
          command.modifiers,
        );
        const domChanged = finalizeObserver();
        const diff = buildOutlineDiff(domChanged);
        const focusChanged = document.activeElement !== beforeActive;
        const changed =
          domChanged ||
          diff.urlChanged ||
          diff.beforeValue !== diff.afterValue ||
          diff.beforeChecked !== diff.afterChecked ||
          diff.beforeExpanded !== diff.afterExpanded ||
          focusChanged;

        return {
          dispatched: true,
          effect: changed ? 'changed' : 'none',
          postcondition: 'met',
          ref,
          action,
          readbackValue: diff.afterValue,
          outlineDiff: diff,
        };
      }

      case 'upload_file': {
        if (
          targetEl.tagName.toLowerCase() !== 'input' ||
          ((targetEl as HTMLInputElement).type || '').toLowerCase() !== 'file'
        ) {
          finalizeObserver();
          return {
            dispatched: false,
            effect: 'none',
            postcondition: 'unmet',
            ref,
            action,
            errorCode: 'UNSUPPORTED_TARGET',
            errorMessage: 'upload_file requires an <input type="file"> target.',
          };
        }

        const inputEl = targetEl as HTMLInputElement;
        if (typeof DataTransfer !== 'function' || typeof File !== 'function') {
          finalizeObserver();
          return {
            dispatched: false,
            effect: 'none',
            postcondition: 'unmet',
            ref,
            action,
            errorCode: 'EXECUTION_FAILED',
            errorMessage: 'DataTransfer/File API is unavailable in this frame.',
          };
        }

        const dt = new DataTransfer();
        let totalBytes = 0;

        for (const payload of command.files) {
          let bytes: Uint8Array<ArrayBuffer>;
          if (payload.chunksBase64 && payload.chunksBase64.length > 0) {
            const parts = payload.chunksBase64.map(decodeBase64ToBytes);
            const sum = parts.reduce((acc, p) => acc + p.byteLength, 0);
            totalBytes += sum;
            if (totalBytes > MAX_UPLOAD_BYTES) {
              finalizeObserver();
              return {
                dispatched: false,
                effect: 'none',
                postcondition: 'unmet',
                ref,
                action,
                errorCode: 'UPLOAD_TOO_LARGE',
                errorMessage: 'Total upload size exceeds 25 MB limit.',
              };
            }
            bytes = new Uint8Array(new ArrayBuffer(sum));
            let offset = 0;
            for (const part of parts) {
              bytes.set(part, offset);
              offset += part.byteLength;
            }
          } else if (payload.bytesBase64 !== undefined) {
            bytes = decodeBase64ToBytes(payload.bytesBase64);
            totalBytes += bytes.byteLength;
            if (totalBytes > MAX_UPLOAD_BYTES) {
              finalizeObserver();
              return {
                dispatched: false,
                effect: 'none',
                postcondition: 'unmet',
                ref,
                action,
                errorCode: 'UPLOAD_TOO_LARGE',
                errorMessage: 'Total upload size exceeds 25 MB limit.',
              };
            }
          } else {
            bytes = new Uint8Array(new ArrayBuffer(0));
          }

          const file = new File([bytes], payload.name, {
            type: payload.mimeType || 'application/octet-stream',
          });
          dt.items.add(file);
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

        inputEl.dispatchEvent(
          new Event('input', { bubbles: true, composed: true }),
        );
        inputEl.dispatchEvent(
          new Event('change', { bubbles: true, composed: true }),
        );

        const actualCount = inputEl.files?.length ?? 0;
        const met = actualCount === command.files.length;
        const domChanged = finalizeObserver();
        const diff = buildOutlineDiff(domChanged);

        return {
          dispatched: true,
          effect: met || domChanged ? 'changed' : 'none',
          postcondition: met ? 'met' : 'unmet',
          ref,
          action,
          readbackValue: `[${actualCount} file(s)]`,
          outlineDiff: diff,
        };
      }
    }
  } catch (err) {
    finalizeObserver();
    const message = err instanceof Error ? err.message : String(err);
    return {
      dispatched: false,
      effect: 'none',
      postcondition: 'unmet',
      ref,
      action,
      errorCode: 'EXECUTION_FAILED',
      errorMessage: message,
    };
  }
}
