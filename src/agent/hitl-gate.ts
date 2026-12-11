import type { CompiledToolName } from '../driver/types';
import { redactSecrets } from '../llm/redaction';
import type { ActionClassification } from '../safety/action-classifier';
import { redactText, redactUrl } from '../safety/redactor';
import { scrubDialogSecretAssignments } from '../safety/secret-patterns';
import {
  type ActiveRunState,
  createAgentId,
  type HitlDecision,
  type HitlRequest,
  type OrchestratorDependencies,
  type OrchestratorEvent,
  type PauseStatusCallback,
  type ToolExecutionOutcome,
} from './types';

interface PendingHitlEntry {
  readonly request: HitlRequest;
  readonly resolve: (decision: HitlDecision) => void;
  readonly reject: (err: Error) => void;
}

export class HitlGate {
  private readonly pending = new Map<string, PendingHitlEntry>();

  constructor(
    private readonly onHitlRequest: OrchestratorDependencies['onHitlRequest'],
    private readonly emit: (event: OrchestratorEvent) => void,
  ) {}

  submitDecision(requestId: string, decision: HitlDecision): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    this.pending.delete(requestId);
    this.emit({
      type: 'hitl_resolved',
      sessionId: entry.request.sessionId,
      requestId,
      decision: { approved: decision.approved },
    });
    entry.resolve(decision);
    return true;
  }

  rejectAll(reason: string): void {
    for (const [reqId, entry] of this.pending.entries()) {
      this.pending.delete(reqId);
      entry.reject(new Error(reason));
    }
  }

  async requestHitl(
    request: HitlRequest,
    signal: AbortSignal,
  ): Promise<HitlDecision> {
    if (signal.aborted) throw new Error('Run aborted before HITL prompt.');

    if (this.onHitlRequest) {
      const handler = this.onHitlRequest;
      return new Promise<HitlDecision>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          reject(new Error('Aborted while awaiting user action.'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        this.emit({
          type: 'hitl_required',
          sessionId: request.sessionId,
          request,
        });

        Promise.resolve(handler(request)).then(
          (decision) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            this.emit({
              type: 'hitl_resolved',
              sessionId: request.sessionId,
              requestId: request.id,
              decision: { approved: decision.approved },
            });
            resolve(decision);
          },
          (err: unknown) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            reject(err instanceof Error ? err : new Error(String(err)));
          },
        );
      });
    }

    return new Promise<HitlDecision>((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(request.id);
        reject(new Error('Aborted while awaiting user action.'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(request.id, {
        request,
        resolve: (decision) => {
          signal.removeEventListener('abort', onAbort);
          resolve(decision);
        },
        reject: (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      });
      this.emit({
        type: 'hitl_required',
        sessionId: request.sessionId,
        request,
      });
    });
  }
}

export interface HitlTargetRef {
  readonly hitlGate: HitlGate;
  readonly run: ActiveRunState;
  readonly turn: number;
  readonly toolCallId: string;
  readonly tool: CompiledToolName;
  readonly tabId: number;
  readonly onPauseStatus: PauseStatusCallback;
}

export async function executeAskUserHitl(
  target: HitlTargetRef,
  prompt: string,
  reason?: string,
): Promise<ToolExecutionOutcome> {
  await target.onPauseStatus('awaiting_user_input');
  const decision = await target.hitlGate.requestHitl(
    {
      id: createAgentId('hitl'),
      sessionId: target.run.sessionId,
      kind: 'ask_user',
      tool: 'ask_user',
      tabId: target.tabId,
      reasons: [],
      summary: reason ?? 'Agent requested user guidance',
      prompt,
    },
    target.run.abortController.signal,
  );
  const rawReply = decision.userResponse ?? decision.reason ?? '';
  const { secrets, complete } = await target.run.getActiveSecrets();
  const scrubbedReply =
    !complete && rawReply.length > 0
      ? '[User reply withheld because vault is locked; unlock vault to verify credentials]'
      : redactText(
          scrubDialogSecretAssignments(redactSecrets(rawReply, secrets)),
        );
  const safeReceiptData = {
    ok: decision.approved,
    response: '[User reply hidden]',
  };
  return {
    receipt: {
      id: target.toolCallId,
      turn: target.turn,
      tool: 'ask_user',
      tabId: target.tabId,
      ok: true,
      summary: decision.approved
        ? 'User answered prompt.'
        : 'User dismissed prompt.',
      data: safeReceiptData,
      timestamp: Date.now(),
    },
    framedContent: target.run.promptFramer.frameUntrusted(
      'tool_receipt',
      JSON.stringify({ ok: decision.approved, response: scrubbedReply }),
    ),
  };
}

export async function gateActionHitl(
  target: HitlTargetRef,
  classification: ActionClassification,
  opts: {
    readonly confirmSummary: string;
    readonly rejectConfirmMessage: string;
    readonly rejectTakeoverMessage: string;
    readonly takeoverSummary: string;
    readonly takeoverData: Record<string, unknown>;
    readonly onTakeoverApproved?: () => void;
  },
): Promise<
  | { readonly proceed: true }
  | { readonly proceed: false; readonly outcome: ToolExecutionOutcome }
> {
  if (
    classification.level !== 'takeover' &&
    classification.level !== 'confirm'
  ) {
    return { proceed: true };
  }
  const isTakeover = classification.level === 'takeover';
  await target.onPauseStatus(
    isTakeover ? 'awaiting_takeover' : 'awaiting_confirmation',
  );

  const hitl = await target.hitlGate.requestHitl(
    {
      id: createAgentId('hitl'),
      sessionId: target.run.sessionId,
      kind: isTakeover ? 'takeover' : 'confirm',
      tool: target.tool,
      tabId: target.tabId,
      reasons: classification.reasons,
      summary: isTakeover ? classification.summary : opts.confirmSummary,
      target: classification.snapshot,
    },
    target.run.abortController.signal,
  );

  if (!hitl.approved) {
    const safeMsg = redactText(
      hitl.reason ??
        (isTakeover ? opts.rejectTakeoverMessage : opts.rejectConfirmMessage),
    );
    return {
      proceed: false,
      outcome: {
        receipt: {
          id: target.toolCallId,
          turn: target.turn,
          tool: target.tool,
          tabId: target.tabId,
          ok: false,
          summary: safeMsg,
          errorCode: 'USER_REJECTED',
          timestamp: Date.now(),
        },
        framedContent: target.run.promptFramer.frameUntrusted(
          'tool_receipt',
          JSON.stringify({
            ok: false,
            errorCode: 'USER_REJECTED',
            message: safeMsg,
          }),
        ),
        countSkipError: true,
      },
    };
  }

  if (isTakeover) {
    opts.onTakeoverApproved?.();
    return {
      proceed: false,
      outcome: {
        receipt: {
          id: target.toolCallId,
          turn: target.turn,
          tool: target.tool,
          tabId: target.tabId,
          ok: true,
          summary: opts.takeoverSummary,
          data: opts.takeoverData,
          timestamp: Date.now(),
        },
        framedContent: target.run.promptFramer.frameUntrusted(
          'tool_receipt',
          JSON.stringify(opts.takeoverData),
        ),
      },
    };
  }
  return { proceed: true };
}

export function gateNavigationHitl(
  target: HitlTargetRef,
  classification: ActionClassification,
  destUrl: string,
  mode: 'navigate' | 'tab_create',
) {
  return gateActionHitl(target, classification, {
    confirmSummary:
      mode === 'tab_create'
        ? `Open new tab at ${redactUrl(destUrl)}`
        : `Navigate to cross-origin URL ${redactUrl(destUrl)}`,
    rejectConfirmMessage:
      mode === 'tab_create'
        ? 'User rejected tab creation.'
        : 'User rejected navigation.',
    rejectTakeoverMessage: 'User cancelled takeover.',
    takeoverSummary: 'Human takeover completed.',
    takeoverData: {
      ok: true,
      takeoverCompleted: true,
      targetUrl: redactUrl(destUrl),
      note: 'Human takeover completed. Call read_page to inspect the current state.',
    },
  });
}

export function gateDomActionHitl(
  target: HitlTargetRef,
  classification: ActionClassification,
  onTakeoverApproved: () => void,
) {
  return gateActionHitl(target, classification, {
    confirmSummary: classification.summary,
    rejectConfirmMessage: 'User rejected action confirmation.',
    rejectTakeoverMessage: 'User cancelled sensitive human takeover.',
    takeoverSummary: `Human takeover completed (${classification.reasons.join(', ')}).`,
    takeoverData: {
      ok: true,
      takeoverCompleted: true,
      reasons: classification.reasons,
      note: 'Human takeover completed. Call read_page before continuing.',
    },
    onTakeoverApproved,
  });
}
