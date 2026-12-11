import type {
  ActionReceipt,
  CompiledToolName,
  DistilledElement,
  PageSnapshot,
  ScreenshotResult,
} from '../driver/types';
import {
  type ActionClassification,
  type ActionKind,
  type ActionRequestContext,
  type LiveTargetMetadata,
  verifyActionTarget,
} from '../safety/action-classifier';
import type { PromptFramer } from '../safety/prompt-framing';
import {
  redactReceipt,
  redactSnapshot,
  redactText,
  redactUrl,
  type SnapshotElement,
} from '../safety/redactor';
import { scrubDialogSecretAssignments } from '../safety/secret-patterns';
import type {
  ActiveRunState,
  OrchestratorEvent,
  ToolExecutionOutcome,
} from './types';

type ExtendedDistilledElement = DistilledElement & {
  readonly nameAttr?: string;
  readonly idAttr?: string;
  readonly id?: string;
  readonly className?: string;
};

export interface OutcomeBuilders {
  fail: (
    code: string,
    msg: string,
    opts?: {
      countSkipError?: boolean;
      abortReason?: 'TARGET_CHANGED' | 'USER_ABORTED';
    },
    tabIdOverride?: number,
  ) => ToolExecutionOutcome;
  ok: (
    summary: string,
    data: unknown,
    opts?: {
      tabId?: number;
      framedContent?: string;
      screenshot?: ScreenshotResult;
    },
  ) => ToolExecutionOutcome;
}

export function createOutcomeBuilders(
  promptFramer: PromptFramer,
  toolCallId: string,
  turn: number,
  tool: CompiledToolName,
  defaultTabId: number,
): OutcomeBuilders {
  const receipt = (
    ok: boolean,
    summary: string,
    tabId: number | undefined,
    extra: Record<string, unknown>,
  ) => ({
    id: toolCallId,
    turn,
    tool,
    ...(tabId !== undefined ? { tabId } : {}),
    ok,
    summary,
    timestamp: Date.now(),
    ...extra,
  });
  return {
    fail(code, msg, opts = {}, tabId = defaultTabId) {
      const safe = redactText(msg);
      return {
        receipt: receipt(false, safe, tabId, { errorCode: code }),
        framedContent: promptFramer.frameUntrusted(
          'tool_receipt',
          JSON.stringify({ ok: false, errorCode: code, message: safe }),
        ),
        ...opts,
      };
    },
    ok(summary, data, opts = {}) {
      const tabId = 'tabId' in opts ? opts.tabId : defaultTabId;
      return {
        receipt: receipt(true, summary, tabId, { data }),
        framedContent:
          opts.framedContent ??
          promptFramer.frameUntrusted('tool_receipt', JSON.stringify(data)),
        ...(opts.screenshot ? { screenshot: opts.screenshot } : {}),
      };
    },
  };
}

export function scrubDialogMessage(message: string): string {
  return redactText(scrubDialogSecretAssignments(message));
}

export function sanitizeActionReceipt(
  rawReceipt: ActionReceipt,
): ActionReceipt {
  const events = rawReceipt.dialogEvents;
  return redactReceipt(
    events?.length
      ? {
          ...rawReceipt,
          dialogEvents: events.map((ev) => ({
            ...ev,
            message: scrubDialogMessage(ev.message),
          })),
        }
      : rawReceipt,
  );
}

function collectNearbyText(
  snapshot: PageSnapshot | undefined,
  target: DistilledElement | undefined,
): string | undefined {
  if (!snapshot || !target) return undefined;
  const related = snapshot.elements
    .filter(
      (el) =>
        el.ref !== target.ref &&
        ((target.recordFingerprint &&
          el.recordFingerprint === target.recordFingerprint) ||
          (target.formAction && el.formAction === target.formAction) ||
          el.frameId === target.frameId),
    )
    .slice(0, 12)
    .map((el) => [el.name, el.value].filter(Boolean).join(' '))
    .filter((txt) => txt.length > 0);
  return related.length > 0 ? related.join(' ').slice(0, 500) : undefined;
}

export function buildLiveTargetMetadata(
  snapshot: PageSnapshot | undefined,
  ref: string | undefined,
  action: ActionKind,
  args: Record<string, unknown>,
  tabUrl: string,
): LiveTargetMetadata {
  const el = ref ? snapshot?.elements.find((c) => c.ref === ref) : undefined;
  const extEl = el as ExtendedDistilledElement | undefined;
  const frameId = el?.frameId;
  const frameElements = snapshot
    ? frameId !== undefined
      ? snapshot.elements.filter((e) => e.frameId === frameId)
      : snapshot.elements
    : [];

  const hasPasswordInput = frameElements.some(
    (e) =>
      e.inputType === 'password' ||
      e.autocomplete === 'current-password' ||
      e.autocomplete === 'new-password' ||
      e.autocomplete === 'one-time-code',
  );
  const hasPaymentInput = frameElements.some(
    (e) =>
      e.autocomplete?.startsWith('cc-') ||
      e.sensitiveReason === 'payment_field' ||
      e.sensitiveReason === 'luhn_card_number' ||
      e.sensitiveReason === 'luhn-card-number',
  );

  const keyArg = typeof args.key === 'string' ? args.key : undefined;
  const isButtonLike =
    el?.tag === 'button' ||
    el?.role === 'button' ||
    (el?.tag === 'input' &&
      (el.inputType === 'submit' || el.inputType === 'button'));
  const isSubmitControl =
    el?.tag === 'button' ||
    (el?.tag === 'input' && el.inputType === 'submit') ||
    (action === 'type_text' && args.pressEnter === true) ||
    (action === 'press_key' &&
      (keyArg === 'Enter' || (keyArg === ' ' && isButtonLike)));

  // INV-005: Always prefer live DOM href/formAction; never let untrusted DOM-tool
  // args.url override or inject a targetUrl onto a live element.
  const liveElementUrl = el?.href ?? el?.formAction;
  const rawTargetUrl =
    liveElementUrl ??
    ((action === 'navigate' || action === 'manage_tabs') &&
    typeof args.url === 'string'
      ? args.url
      : undefined);

  return {
    ref: el?.ref ?? ref,
    tagName: el?.tag,
    role: el?.role,
    inputType: el?.inputType,
    autocomplete: el?.autocomplete,
    accessibleName: el?.name,
    placeholder: el?.placeholder,
    nameAttr: extEl?.nameAttr ?? (el?.name || undefined),
    idAttr: extEl?.idAttr ?? extEl?.id,
    className: extEl?.className,
    formAction: el?.formAction,
    formMethod: el?.formMethod,
    isSubmitControl,
    hasPasswordInput,
    hasPaymentInput,
    isFileSystemPicker:
      action === 'click' && el?.tag === 'input' && el?.inputType === 'file'
        ? true
        : undefined,
    pageUrl: tabUrl || snapshot?.url,
    targetUrl: rawTargetUrl,
    nearbyText: collectNearbyText(snapshot, el),
    recordFingerprint: el?.recordFingerprint,
    frameUrl:
      !snapshot || frameId === undefined
        ? snapshot?.url
        : (snapshot.frames.find((f) => f.frameId === frameId)?.url ??
          snapshot.url),
  };
}

export function buildActionRequestContext(
  tool: CompiledToolName,
  args: Record<string, unknown>,
  pageUrl: string,
): ActionRequestContext {
  const key =
    typeof args.key === 'string'
      ? args.key
      : tool === 'type_text' && args.pressEnter === true
        ? 'Enter'
        : undefined;
  const targetUrl =
    (tool === 'navigate' || tool === 'manage_tabs') &&
    typeof args.url === 'string'
      ? args.url
      : undefined;
  return { action: tool, pageUrl, targetUrl, key };
}

export function toRedactedSnapshotPayload(snapshot: PageSnapshot) {
  const inputElements: SnapshotElement[] = snapshot.elements.map((el) => ({
    ...el,
    tagName: el.tag,
    accessibleName: el.name,
  }));
  return {
    tabId: snapshot.tabId,
    url: redactUrl(snapshot.url),
    title: redactText(snapshot.title),
    skippedFrames: snapshot.skippedFrames,
    elements: redactSnapshot(inputElements).redacted,
    scrollContainers: snapshot.frames.flatMap((f) => f.scrollContainers),
    fileInputs: snapshot.frames.flatMap((f) => f.fileInputs),
  };
}

export function buildCaptureViewOutcome(
  shot: ScreenshotResult,
  out: OutcomeBuilders,
): ToolExecutionOutcome {
  return out.ok(
    `Captured ${shot.width}x${shot.height} view (${shot.maskedRectCount} sensitive regions masked).`,
    {
      width: shot.width,
      height: shot.height,
      originalWidth: shot.originalWidth,
      originalHeight: shot.originalHeight,
      scale: shot.scale,
      inverseScale: shot.inverseScale,
      maskedRectCount: shot.maskedRectCount,
    },
    { screenshot: shot },
  );
}

export function buildReadPageOutcome(
  snapshot: PageSnapshot,
  promptFramer: PromptFramer,
  out: OutcomeBuilders,
): ToolExecutionOutcome {
  const redacted = toRedactedSnapshotPayload(snapshot);
  return out.ok(
    `Read ${snapshot.elements.length} elements from ${redactUrl(snapshot.url)}.`,
    {
      url: redacted.url,
      elementCount: snapshot.elements.length,
      skippedFrames: snapshot.skippedFrames.length,
    },
    {
      framedContent: promptFramer.framePageContext({
        url: snapshot.url,
        title: snapshot.title,
        dialogMessages: snapshot.dialogEvents.map(
          (d) =>
            `${d.kind}: ${scrubDialogMessage(d.message)} (returned ${String(d.returnValue)})`,
        ),
        snapshot: JSON.stringify(redacted),
      }),
    },
  );
}

export function buildActuateOutcome(
  rawReceipt: ActionReceipt,
  tool: CompiledToolName,
  out: OutcomeBuilders,
  ref?: string,
): ToolExecutionOutcome {
  const clean = sanitizeActionReceipt(rawReceipt);
  const ok =
    tool === 'scroll' ? !clean.errorCode : clean.dispatched && !clean.errorCode;
  const receiptRef = clean.ref || ref;
  const defaultSummary =
    tool === 'scroll'
      ? `Scrolled ${clean.ref}.`
      : `${tool}(${clean.ref}) -> effect=${clean.effect}, postcondition=${clean.postcondition}`;
  const summary = redactText(clean.errorMessage ?? defaultSummary);
  if (!ok) {
    return out.fail(clean.errorCode ?? 'EXECUTION_ERROR', summary);
  }
  const base = out.ok(summary, clean);
  return {
    ...base,
    ...(tool !== 'scroll' &&
    clean.effect === 'none' &&
    receiptRef !== 'document'
      ? { noEffectRef: receiptRef }
      : {}),
    ...(tool !== 'scroll' &&
    clean.effect === 'changed' &&
    receiptRef !== 'document'
      ? { changedRef: receiptRef }
      : {}),
  };
}

export async function verifyLiveTargetBeforeActuate(params: {
  run: ActiveRunState;
  tabId: number;
  tool: CompiledToolName;
  ref: string | undefined;
  args: Record<string, unknown>;
  currentUrl: string;
  cls: ActionClassification;
  reqCtx: ActionRequestContext;
  out: OutcomeBuilders;
  emit: (event: OrchestratorEvent) => void;
}): Promise<ToolExecutionOutcome | null> {
  const { run, tabId, tool, ref } = params;
  // INV-005: Always re-read live DOM metadata and run TOCTOU verification
  // immediately prior to ANY mutating DOM dispatch (including allow-level).
  const liveSnap = await run.driver.readPage(tabId);
  run.lastSnapshots.set(tabId, liveSnap);
  const hasRef = !ref || liveSnap.elements.some((e) => e.ref === ref);
  const liveMeta = hasRef
    ? buildLiveTargetMetadata(
        liveSnap,
        ref,
        tool,
        params.args,
        liveSnap.url || params.currentUrl,
      )
    : null;
  const toctou = verifyActionTarget(
    params.cls.snapshot,
    liveMeta,
    params.reqCtx,
  );
  if (toctou.ok) return null;

  params.emit({
    type: 'toctou_abort',
    sessionId: run.sessionId,
    tool,
    ref: ref ?? 'document',
    reason: toctou.reason,
    changes: toctou.changes,
  });
  return params.out.fail('TARGET_CHANGED', toctou.reason, {
    abortReason: 'TARGET_CHANGED',
  });
}
