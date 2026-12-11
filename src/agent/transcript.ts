import type { CompiledToolName, ScreenshotResult } from '../driver/types';
import type { LlmMessage, LlmToolCall, LlmUserContentPart } from '../llm/types';
import type { PromptFramer } from '../safety/prompt-framing';
import { redactText } from '../safety/redactor';
import { stripDataUrlPrefix } from '../shared/base64';
import type {
  AgentRunStatus,
  AgentSessionStore,
  CheckpointToolReceipt,
  SessionCheckpoint,
} from './session-store';
import type {
  ActiveRunState,
  CircuitBreakerReason,
  LoopContext,
  LoopMutableState,
  OrchestratorEvent,
  RunBaseOptions,
  RunResult,
  StopReason,
  ToolExecutionOutcome,
} from './types';

export function buildInitialTurnMessages(
  promptFramer: PromptFramer,
  systemInstructions: string,
  goal: string,
): { messages: LlmMessage[]; messageTurns: number[] } {
  const framed = promptFramer.buildFramedTurnPrompt({
    systemInstructions,
    userGoal: goal,
  });
  return {
    messages: [
      { role: 'system', content: framed.systemPrompt },
      { role: 'user', content: framed.userPrompt },
    ],
    messageTurns: [0, 0],
  };
}

/**
 * Replaces image parts produced strictly before the most recent prior turn
 * (`msgTurn < currentTurn - 1`) with a concise text placeholder so older
 * screenshots never bloat LLM context.
 */
export function elideOldScreenshots(
  messages: readonly LlmMessage[],
  messageTurns: readonly number[],
  currentTurn: number,
): LlmMessage[] {
  const minKeptTurn = currentTurn - 1;
  return messages.map((msg, idx) => {
    if (msg.role !== 'user' || typeof msg.content === 'string') return msg;
    const msgTurn = messageTurns[idx] ?? 0;
    if (msgTurn >= minKeptTurn) return msg;
    let changed = false;
    const nextParts: LlmUserContentPart[] = msg.content.map((part) => {
      if (part.type === 'image') {
        changed = true;
        return {
          type: 'text',
          text: `[Screenshot from turn ${msgTurn} elided to preserve context budget]`,
        };
      }
      return part;
    });
    return changed ? { ...msg, content: nextParts } : msg;
  });
}

/**
 * Repairs assistant messages whose `toolCalls` lack matching `role: 'tool'`
 * responses so OpenAI/Anthropic wire adapters never reject resumed transcripts.
 */
export function repairDanglingToolCalls(
  messages: readonly LlmMessage[],
  messageTurns: readonly number[],
  promptFramer: PromptFramer,
): { messages: LlmMessage[]; messageTurns: number[]; repairedCount: number } {
  const nextMessages: LlmMessage[] = [];
  const nextTurns: number[] = [];
  let repairedCount = 0;

  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    const turn = messageTurns[i] ?? 0;
    if (!msg) {
      i += 1;
      continue;
    }
    nextMessages.push(msg);
    nextTurns.push(turn);

    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const answeredIds = new Set<string>();
      let j = i + 1;
      while (j < messages.length && messages[j]?.role === 'tool') {
        const toolMsg = messages[j] as Extract<LlmMessage, { role: 'tool' }>;
        answeredIds.add(toolMsg.toolCallId);
        nextMessages.push(toolMsg);
        nextTurns.push(messageTurns[j] ?? turn);
        j += 1;
      }
      for (const tc of msg.toolCalls) {
        if (!answeredIds.has(tc.id)) {
          repairedCount += 1;
          nextMessages.push({
            role: 'tool',
            toolCallId: tc.id,
            toolName: tc.name,
            isError: true,
            content: promptFramer.frameUntrusted(
              'tool_receipt',
              JSON.stringify({
                ok: false,
                errorCode: 'TOOL_INTERRUPTED',
                message: `Tool call "${tc.name}" (${tc.id}) was interrupted before completion.`,
              }),
            ),
          });
          nextTurns.push(turn);
        }
      }
      i = j;
      continue;
    }
    i += 1;
  }

  return { messages: nextMessages, messageTurns: nextTurns, repairedCount };
}

export function buildResumedLoopContext(params: {
  checkpoint: SessionCheckpoint;
  activeTabId: number;
  target: LoopContext['target'];
  promptFramer: PromptFramer;
  options: RunBaseOptions;
}): LoopContext {
  const { checkpoint: cp, promptFramer, options } = params;
  const rawMessages = [...cp.messages];
  if (options.systemInstructions && rawMessages[0]?.role === 'system') {
    const framed = promptFramer.buildFramedTurnPrompt({
      systemInstructions: options.systemInstructions,
      userGoal: cp.goal,
    });
    rawMessages[0] = { role: 'system', content: framed.systemPrompt };
  }
  const rawTurns =
    cp.messageTurns.length === rawMessages.length
      ? [...cp.messageTurns]
      : rawMessages.map(() => 0);
  const repaired = repairDanglingToolCalls(rawMessages, rawTurns, promptFramer);
  return {
    goal: cp.goal,
    activeTabId: params.activeTabId,
    resumed: true,
    target: params.target,
    messages: repaired.messages,
    messageTurns: repaired.messageTurns,
    receipts: [...cp.receipts],
    initialTurnCount: cp.turnCount,
    initialConsecutiveErrors: cp.consecutiveErrors,
    initialNoEffectByRef: new Map(Object.entries(cp.noEffectByRef)),
    createdAt: cp.createdAt,
    options,
  };
}

export function recordInvalidToolCall(
  run: ActiveRunState,
  state: LoopMutableState,
  toolCall: LlmToolCall,
  errorCode: string,
  message: string,
  emit: (event: OrchestratorEvent) => void,
): void {
  const safeMsg = redactText(message);
  const errReceipt: CheckpointToolReceipt = {
    id: toolCall.id,
    turn: state.turnCount,
    tool: toolCall.name || 'unknown',
    ok: false,
    summary: safeMsg,
    errorCode,
    timestamp: Date.now(),
  };
  state.receipts.push(errReceipt);
  state.messages.push({
    role: 'tool',
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    isError: true,
    content: run.promptFramer.frameUntrusted(
      'tool_receipt',
      JSON.stringify({ ok: false, errorCode, message: safeMsg }),
    ),
  });
  state.messageTurns.push(state.turnCount);
  emit({
    type: 'tool_execution_done',
    sessionId: run.sessionId,
    turn: state.turnCount,
    receipt: errReceipt,
  });
}

export function recordValidToolOutcome(
  run: ActiveRunState,
  state: LoopMutableState,
  toolCallId: string,
  tool: CompiledToolName,
  targetTabId: number,
  outcome: ToolExecutionOutcome,
  pendingShots: Array<{ shot: ScreenshotResult; tabId: number }>,
  emit: (event: OrchestratorEvent) => void,
): void {
  if (outcome.screenshot)
    pendingShots.push({ shot: outcome.screenshot, tabId: targetTabId });
  state.receipts.push(outcome.receipt);
  state.messages.push({
    role: 'tool',
    toolCallId,
    toolName: tool,
    isError: !outcome.receipt.ok,
    content: outcome.framedContent,
  });
  state.messageTurns.push(state.turnCount);
  emit({
    type: 'tool_execution_done',
    sessionId: run.sessionId,
    turn: state.turnCount,
    receipt: outcome.receipt,
  });
}

export function evaluateOutcomeLimits(
  state: LoopMutableState,
  outcome: ToolExecutionOutcome,
  maxErrors: number,
  maxNoEffect: number,
):
  | { readonly kind: 'ok' }
  | {
      readonly kind: 'breaker';
      readonly reason: CircuitBreakerReason;
      readonly detail: string;
    } {
  if (!outcome.receipt.ok && !outcome.countSkipError)
    state.consecutiveErrors += 1;
  else if (outcome.receipt.ok) state.consecutiveErrors = 0;

  if (state.consecutiveErrors >= maxErrors) {
    return {
      kind: 'breaker',
      reason: 'CONSECUTIVE_ERRORS_EXCEEDED',
      detail: `Circuit breaker triggered: ${state.consecutiveErrors} consecutive tool errors.`,
    };
  }
  if (outcome.noEffectRef) {
    const count = (state.noEffectByRef.get(outcome.noEffectRef) ?? 0) + 1;
    state.noEffectByRef.set(outcome.noEffectRef, count);
    if (count >= maxNoEffect) {
      return {
        kind: 'breaker',
        reason: 'NO_EFFECT_RETRIES_EXCEEDED',
        detail: `Circuit breaker triggered: ${count} consecutive no-effect retries on ref "${outcome.noEffectRef}".`,
      };
    }
  } else if (outcome.changedRef) {
    state.noEffectByRef.delete(outcome.changedRef);
  }
  return { kind: 'ok' };
}

export function appendScreenshotMessages(
  messages: LlmMessage[],
  messageTurns: number[],
  pendingScreenshots: ReadonlyArray<{ shot: ScreenshotResult; tabId: number }>,
  turnCount: number,
): void {
  for (const item of pendingScreenshots) {
    messages.push({
      role: 'user',
      content: [
        {
          type: 'text',
          text: `Viewport screenshot for tab ${item.tabId} (${item.shot.width}x${item.shot.height}, scale=${item.shot.scale}, inverseScale=${item.shot.inverseScale}, maskedRectCount=${item.shot.maskedRectCount}).`,
        },
        {
          type: 'image',
          mediaType: item.shot.mimeType,
          data: stripDataUrlPrefix(item.shot.dataUrl),
          detail: 'high',
        },
      ],
    });
    messageTurns.push(turnCount);
  }
}

export function createLoopHelpers(params: {
  sessionStore: AgentSessionStore;
  run: ActiveRunState;
  goal: string;
  createdAt: number;
  state: LoopMutableState;
  getFinalText: () => string;
  emit: (event: OrchestratorEvent) => void;
}) {
  const { run, sessionStore, state, emit } = params;

  const saveCp = async (
    status: AgentRunStatus,
    turn = state.turnCount,
    stopReason?: string,
  ) => {
    const checkpoint: SessionCheckpoint = {
      sessionId: run.sessionId,
      goal: params.goal,
      mode: run.mode,
      status,
      attachedTabIds: Array.from(run.attachedTabs),
      activeTabId: state.activeTabId,
      hasIncognitoTab: run.hasIncognitoTab,
      turnCount: state.turnCount,
      consecutiveErrors: state.consecutiveErrors,
      noEffectByRef: Object.fromEntries(state.noEffectByRef),
      messages: state.messages,
      messageTurns: state.messageTurns,
      receipts: state.receipts,
      promptNonce: run.promptFramer.nonce,
      ...(stopReason ? { stopReason } : {}),
      createdAt: params.createdAt,
      updatedAt: Date.now(),
    };
    const result = await sessionStore.saveCheckpoint(checkpoint);
    emit({ type: 'checkpoint_saved', sessionId: run.sessionId, turn, result });
  };

  const finish = async (
    status: AgentRunStatus,
    stopReason: StopReason,
    detail?: string,
    error?: string,
    remediationHint?: string,
  ): Promise<RunResult> => {
    const finalText = params.getFinalText();
    await saveCp(status, state.turnCount, stopReason);
    if (status === 'completed') {
      emit({
        type: 'run_completed',
        sessionId: run.sessionId,
        turnCount: state.turnCount,
        finalText,
      });
    } else if (status === 'error') {
      emit({
        type: 'run_error',
        sessionId: run.sessionId,
        error: error ?? detail ?? 'Agent run error',
        ...(remediationHint !== undefined ? { remediationHint } : {}),
      });
    } else {
      emit({
        type: 'run_aborted',
        sessionId: run.sessionId,
        stopReason,
        detail: detail ?? stopReason,
      });
    }
    return {
      sessionId: run.sessionId,
      status,
      stopReason,
      finalText,
      turnCount: state.turnCount,
      receipts: state.receipts,
      attachedTabIds: Array.from(run.attachedTabs),
      hasIncognitoTab: run.hasIncognitoTab,
      ...(error !== undefined ? { error } : {}),
      ...(remediationHint !== undefined ? { remediationHint } : {}),
    };
  };

  const tripBreaker = (reason: CircuitBreakerReason, detail: string) => {
    emit({ type: 'circuit_breaker', sessionId: run.sessionId, reason, detail });
    return finish('aborted', reason, detail);
  };

  return { saveCp, finish, tripBreaker };
}
