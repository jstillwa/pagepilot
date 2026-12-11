import type { Rect } from '../../driver/types';
import { classifyElementSensitivity } from './sensitivity';
import { getComposedChildren } from './shadow';

interface ElementWithCheckVisibility {
  checkVisibility?: (opts?: {
    checkOpacity?: boolean;
    checkVisibilityCSS?: boolean;
  }) => boolean;
}

export function getStyle(el: Element): CSSStyleDeclaration | null {
  try {
    return typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
  } catch {
    return null;
  }
}

function checkElementVisibility(
  el: Element,
  options: { checkOpacity: boolean; checkAriaHidden: boolean },
): boolean {
  if (el.hasAttribute('hidden') || el.hasAttribute('inert')) return false;
  if (options.checkAriaHidden && el.getAttribute('aria-hidden') === 'true') {
    return false;
  }

  const style = getStyle(el);
  if (style) {
    if (style.display === 'none') return false;
    if (style.visibility === 'hidden' || style.visibility === 'collapse') {
      return false;
    }
    if (options.checkOpacity) {
      const opacity = Number.parseFloat(style.opacity);
      if (!Number.isNaN(opacity) && opacity <= 0) return false;
    }
  }

  // display: contents (and <slot>) lack a layout box, so checkVisibility() returns false.
  if (el.tagName.toLowerCase() === 'slot' || style?.display === 'contents') {
    return true;
  }

  const checkVis = (el as unknown as ElementWithCheckVisibility)
    .checkVisibility;
  if (typeof checkVis === 'function') {
    try {
      if (
        !checkVis.call(el, {
          checkOpacity: options.checkOpacity,
          checkVisibilityCSS: true,
        })
      ) {
        return false;
      }
    } catch {
      // Fallback to style checks above.
    }
  }

  return true;
}

export function isElementVisible(el: Element): boolean {
  return checkElementVisibility(el, {
    checkOpacity: true,
    checkAriaHidden: true,
  });
}

export function isElementActionableVisible(el: Element): boolean {
  return checkElementVisibility(el, {
    checkOpacity: false,
    checkAriaHidden: false,
  });
}

export function parseAriaBool(raw: string | null): boolean | undefined {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return undefined;
}

export function getSafeRect(el: Element): Rect {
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
}

export function collectVisibleText(
  node: Node,
  includeHidden = false,
  depth = 0,
): string {
  if (depth > 20) return '';
  if (node.nodeType === 3) {
    return (node.textContent || '').replace(/\s+/g, ' ');
  }
  if (node.nodeType !== 1) return '';
  const el = node as Element;
  if (!includeHidden && !isElementVisible(el)) return '';
  const tag = el.tagName.toLowerCase();
  if (tag === 'script' || tag === 'style' || tag === 'noscript') return '';
  if (classifyElementSensitivity(el)) return '';

  const { nodes } = getComposedChildren(el, false, undefined);
  let out = '';
  for (const child of nodes) {
    out += collectVisibleText(child, includeHidden, depth + 1);
  }
  return out;
}

export function getAccessibleName(el: Element, includeHidden = false): string {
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
        const text = collectVisibleText(target, includeHidden).trim();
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
          const txt = collectVisibleText(lbl, includeHidden).trim();
          if (txt) return txt.slice(0, 200);
        }
      } catch {
        // Ignore selector edge cases.
      }
    }
    const parentLabel = el.closest?.('label');
    if (parentLabel) {
      const txt = collectVisibleText(parentLabel, includeHidden).trim();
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

  return collectVisibleText(el, includeHidden).trim().slice(0, 200);
}
