import type { ActionReceipt, ActuatorCommand } from '../../driver/types';
import { hitTestDeepElement } from '../dom/shadow';
import { dispatchKeySequence } from './events';
import type { HandlerContext } from './input-handlers';
import { buildOutlineDiff, tryFocus } from './state';

export function handleClick(
  targetEl: Element,
  command: Extract<ActuatorCommand, { kind: 'click' }>,
  ctx: HandlerContext,
): ActionReceipt {
  tryFocus(targetEl);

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
    dispatchTarget.dispatchEvent(new PointerEvent('pointerdown', pointerInit));
  }
  dispatchTarget.dispatchEvent(new MouseEvent('mousedown', pointerInit));
  if (typeof PointerEvent === 'function') {
    dispatchTarget.dispatchEvent(new PointerEvent('pointerup', pointerInit));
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

  const domChanged = ctx.finalizeObserver();
  const diff = buildOutlineDiff(
    targetEl,
    ctx.before,
    ctx.beforeUrl,
    domChanged,
  );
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
    ref: ctx.ref,
    action: 'click',
    readbackValue: diff.afterValue,
    readbackText: diff.afterName || undefined,
    outlineDiff: diff,
  };
}

export function handleScroll(
  targetEl: Element,
  command: Extract<ActuatorCommand, { kind: 'scroll' }>,
  ctx: HandlerContext,
): ActionReceipt {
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

  targetEl.scrollTop =
    maxTop > 0
      ? Math.min(maxTop, Math.max(0, beforeTop + dy))
      : Math.max(0, beforeTop + dy);
  targetEl.scrollLeft =
    maxLeft > 0
      ? Math.min(maxLeft, Math.max(0, beforeLeft + dx))
      : Math.max(0, beforeLeft + dx);
  targetEl.dispatchEvent(
    new Event('scroll', { bubbles: false, composed: true }),
  );

  const afterTop = targetEl.scrollTop || 0;
  const afterLeft = targetEl.scrollLeft || 0;
  const moved = afterTop !== beforeTop || afterLeft !== beforeLeft;
  const domChanged = ctx.finalizeObserver();
  const diff = buildOutlineDiff(
    targetEl,
    ctx.before,
    ctx.beforeUrl,
    domChanged,
  );

  return {
    dispatched: true,
    effect: moved || domChanged ? 'changed' : 'none',
    postcondition: moved ? 'met' : 'unmet',
    ref: ctx.ref,
    action: 'scroll',
    scrollPosition: { scrollTop: afterTop, scrollLeft: afterLeft },
    outlineDiff: diff,
  };
}

export function handlePressKey(
  targetEl: Element,
  command: Extract<ActuatorCommand, { kind: 'press_key' }>,
  ctx: HandlerContext,
): ActionReceipt {
  if (command.ref) tryFocus(targetEl);
  dispatchKeySequence(targetEl, command.key, command.code, command.modifiers);
  const domChanged = ctx.finalizeObserver();
  const diff = buildOutlineDiff(
    targetEl,
    ctx.before,
    ctx.beforeUrl,
    domChanged,
  );
  const focusChanged = document.activeElement !== ctx.beforeActive;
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
    ref: ctx.ref,
    action: 'press_key',
    readbackValue: diff.afterValue,
    outlineDiff: diff,
  };
}
