interface ChromeDomHost {
  chrome?: {
    dom?: {
      openOrClosedShadowRoot?: (el: Element) => ShadowRoot | null;
    };
  };
}

interface MozillaShadowElement {
  openOrClosedShadowRoot?: ShadowRoot | null;
}

export interface ShadowRootMatch {
  root: ShadowRoot;
  mode: 'open' | 'closed';
}

export interface ComposedChildren {
  nodes: Iterable<Node>;
  inShadow: boolean;
  shadowMode?: 'open' | 'closed';
}

export function getShadowRoot(el: Element): ShadowRootMatch | null {
  const openOrClosedFn = (globalThis as unknown as ChromeDomHost).chrome?.dom
    ?.openOrClosedShadowRoot;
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

  const mozillaRoot = (el as unknown as MozillaShadowElement)
    .openOrClosedShadowRoot;
  if (mozillaRoot) {
    return {
      root: mozillaRoot,
      mode: el.shadowRoot === mozillaRoot ? 'open' : 'closed',
    };
  }

  if (el.shadowRoot) {
    return { root: el.shadowRoot, mode: 'open' };
  }
  return null;
}

export function getComposedChildren(
  el: Element,
  currentInShadow: boolean,
  currentShadowMode: 'open' | 'closed' | undefined,
): ComposedChildren {
  const sr = getShadowRoot(el);
  if (sr) {
    return {
      nodes: sr.root.childNodes,
      inShadow: true,
      shadowMode: sr.mode,
    };
  }
  if (el.tagName.toLowerCase() === 'slot') {
    const assigned = (el as HTMLSlotElement).assignedNodes?.({
      flatten: true,
    });
    return {
      nodes:
        assigned && assigned.length > 0 ? assigned : Array.from(el.childNodes),
      inShadow: currentInShadow,
      shadowMode: currentShadowMode,
    };
  }
  return {
    nodes: el.childNodes,
    inShadow: currentInShadow,
    shadowMode: currentShadowMode,
  };
}

export function hitTestDeepElement(x: number, y: number): Element | null {
  if (typeof document.elementFromPoint !== 'function') return null;
  let current = document.elementFromPoint(x, y);
  let depth = 0;
  while (current && depth < 12) {
    depth += 1;
    const sr = getShadowRoot(current)?.root;
    if (!sr || typeof sr.elementFromPoint !== 'function') break;
    const inner = sr.elementFromPoint(x, y);
    if (!inner || inner === current) break;
    current = inner;
  }
  return current;
}
