import {
  AgentCredentialError,
  AgentDomainBlockedError,
  type HitlDecision,
  type HitlRequest,
  type OrchestratorEvent,
} from '../../src/agent/orchestrator';
import type { CheckpointToolReceipt } from '../../src/agent/session-store';
import type { CompiledToolName } from '../../src/driver/types';
import { redactText, redactUrl } from '../../src/safety/redactor';
import { getErrorMessage } from '../../src/shared/errors';
import {
  VaultLockedError,
  VaultUninitializedError,
} from '../../src/vault/vault-store';

export type TranscriptItem =
  | { kind: 'user'; id: string; text: string }
  | {
      kind: 'assistant';
      id: string;
      turn: number;
      text: string;
      reasoning: string;
      streaming: boolean;
    }
  | {
      kind: 'tool_pending';
      id: string;
      toolCallId: string;
      tool: CompiledToolName;
    }
  | { kind: 'receipt'; id: string; receipt: CheckpointToolReceipt }
  | {
      kind: 'hitl';
      id: string;
      request: HitlRequest;
      resolution?: HitlDecision;
    }
  | {
      kind: 'notice';
      id: string;
      tone: 'info' | 'warn' | 'err';
      text: string;
      detail?: string;
    };

export function createItemId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function finalizeStaleTranscriptItems(
  items: readonly TranscriptItem[],
  cancelReason: string,
): TranscriptItem[] {
  const result: TranscriptItem[] = [];
  for (const item of items) {
    if (item.kind === 'tool_pending') continue;
    if (item.kind === 'assistant') {
      result.push({ ...item, streaming: false });
      continue;
    }
    if (item.kind === 'hitl' && item.resolution === undefined) {
      result.push({
        ...item,
        resolution: { approved: false, reason: cancelReason },
      });
      continue;
    }
    result.push(item);
  }
  return result;
}

function appendAssistantDelta(
  prev: readonly TranscriptItem[],
  turn: number,
  field: 'text' | 'reasoning',
  delta: string,
): TranscriptItem[] {
  const last = prev.at(-1);
  if (last && last.kind === 'assistant' && last.turn === turn) {
    const updated = [...prev];
    updated[updated.length - 1] = {
      ...last,
      [field]: last[field] + delta,
      streaming: true,
    };
    return updated;
  }
  return [
    ...prev,
    {
      kind: 'assistant',
      id: createItemId('asst'),
      turn,
      text: field === 'text' ? delta : '',
      reasoning: field === 'reasoning' ? delta : '',
      streaming: true,
    },
  ];
}

export function applyOrchestratorEvent(
  prev: TranscriptItem[],
  event: OrchestratorEvent,
): TranscriptItem[] {
  switch (event.type) {
    case 'run_started':
      if (!event.resumed) return prev;
      return [
        ...prev,
        {
          kind: 'notice',
          id: createItemId('notice'),
          tone: 'info',
          text: `Resumed session ${event.sessionId} in ${event.mode} mode.`,
        },
      ];

    case 'text_delta':
      return appendAssistantDelta(prev, event.turn, 'text', event.text);

    case 'reasoning_delta':
      return appendAssistantDelta(prev, event.turn, 'reasoning', event.text);

    case 'tool_execution_start':
      return [
        ...prev,
        {
          kind: 'tool_pending',
          id: createItemId('pending'),
          toolCallId: event.toolCallId,
          tool: event.tool,
        },
      ];

    case 'tool_execution_done': {
      const next = prev.filter(
        (item) =>
          !(
            item.kind === 'tool_pending' && item.toolCallId === event.receipt.id
          ),
      );
      next.push({
        kind: 'receipt',
        id: createItemId('rcpt'),
        receipt: event.receipt,
      });
      return next;
    }

    case 'hitl_required':
      return [
        ...prev,
        {
          kind: 'hitl',
          id: createItemId('hitl'),
          request: event.request,
        },
      ];

    case 'hitl_resolved':
      return prev.map((item) =>
        item.kind === 'hitl' && item.request.id === event.requestId
          ? { ...item, resolution: event.decision }
          : item,
      );

    case 'toctou_abort':
      return [
        ...prev,
        {
          kind: 'notice',
          id: createItemId('toctou'),
          tone: 'err',
          text: `Safety Abort (TOCTOU): ${redactText(event.reason)}`,
          detail: redactText(event.changes.join('; ')),
        },
      ];

    case 'circuit_breaker':
      return [
        ...prev,
        {
          kind: 'notice',
          id: createItemId('breaker'),
          tone: 'warn',
          text: redactText(event.detail),
        },
      ];

    case 'blocked_navigation':
      return [
        ...prev,
        {
          kind: 'notice',
          id: createItemId('dnr'),
          tone: 'warn',
          text: `Navigation blocked by domain policy: ${redactUrl(event.event.url)}`,
        },
      ];

    case 'turn_completed':
      return prev.map((item) =>
        item.kind === 'assistant' && item.turn === event.turn
          ? { ...item, streaming: false }
          : item,
      );

    case 'run_completed':
      return prev.map((item) =>
        item.kind === 'assistant' ? { ...item, streaming: false } : item,
      );

    case 'run_aborted':
      return [
        ...finalizeStaleTranscriptItems(prev, 'Cancelled (run stopped).'),
        {
          kind: 'notice',
          id: createItemId('abort'),
          tone: 'warn',
          text: `Run stopped (${event.stopReason}): ${redactText(event.detail)}`,
        },
      ];

    case 'run_error':
      return [
        ...finalizeStaleTranscriptItems(prev, 'Cancelled (run error).'),
        {
          kind: 'notice',
          id: createItemId('err'),
          tone: 'err',
          text: redactText(event.error),
          ...(event.remediationHint
            ? { detail: redactText(event.remediationHint) }
            : {}),
        },
      ];

    default:
      return prev;
  }
}

export function buildRunErrorNotice(
  err: unknown,
  resumed = false,
): TranscriptItem {
  const raw = redactText(getErrorMessage(err, 0, String(err)));
  const text = resumed ? `Failed to resume session: ${raw}` : raw;
  let detail: string | undefined;
  if (
    err instanceof VaultLockedError ||
    err instanceof VaultUninitializedError ||
    err instanceof AgentCredentialError
  ) {
    detail = 'Open Settings & Key Vault to configure or unlock credentials.';
  } else if (err instanceof AgentDomainBlockedError) {
    detail = err.decision.detail ? redactText(err.decision.detail) : undefined;
  }
  return {
    kind: 'notice',
    id: createItemId('err'),
    tone: 'err',
    text,
    detail,
  };
}
