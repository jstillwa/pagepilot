export function createDomObserver(targetEl: Element): () => boolean {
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

  return (): boolean => {
    if (!observer) return domMutated;
    const pending = observer.takeRecords();
    if (pending.length > 0) domMutated = true;
    observer.disconnect();
    return domMutated;
  };
}

export function resetReactTracker(
  el: Element,
  prevValue: string,
  nextValue: string,
): void {
  const tracker = (
    el as unknown as {
      _valueTracker?: {
        setValue?: (v: string) => void;
      };
    }
  )._valueTracker;
  if (tracker && typeof tracker.setValue === 'function') {
    tracker.setValue(prevValue === nextValue ? '' : prevValue);
  }
}

export function setNativeInputValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  nextValue: string,
): void {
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
}

export function dispatchInputEvent(
  el: Element,
  type: 'beforeinput' | 'input',
  data: string | null,
  inputType = 'insertText',
): void {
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
}

export function dispatchKeySequence(
  el: Element,
  key: string,
  code?: string,
  modifiers?: {
    ctrl?: boolean;
    alt?: boolean;
    shift?: boolean;
    meta?: boolean;
  },
): boolean {
  const init: KeyboardEventInit = {
    key,
    code: code || (key.length === 1 ? `Key${key.toUpperCase()}` : key),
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
}
