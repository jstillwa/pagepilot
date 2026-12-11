import {
  type DomActuateToolName,
  type ParsedToolCall,
  toActuatorCommand,
} from '../driver/tool-contract';
import type { PageSnapshot, ScreenshotResult } from '../driver/types';
import type { LlmToolCall } from '../llm/types';
import { classifyAction } from '../safety/action-classifier';
import { redactText, redactUrl } from '../safety/redactor';
import { getErrorMessage } from '../shared/errors';
import {
  executeAskUserHitl,
  gateDomActionHitl,
  gateNavigationHitl,
  type HitlGate,
  type HitlTargetRef,
} from './hitl-gate';
import {
  buildActionRequestContext,
  buildActuateOutcome,
  buildCaptureViewOutcome,
  buildLiveTargetMetadata,
  buildReadPageOutcome,
  createOutcomeBuilders,
  type OutcomeBuilders,
  verifyLiveTargetBeforeActuate,
} from './snapshot-bridge';
import {
  executeManageTabsCall,
  failIfBlockedUrl,
  recordKnownHttpUrl,
} from './tab-session';
import { parseAndValidateToolCall } from './tools';
import {
  evaluateOutcomeLimits,
  recordInvalidToolCall,
  recordValidToolOutcome,
} from './transcript';
import type {
  ActiveRunState,
  LoopMutableState,
  OrchestratorEvent,
  PauseStatusCallback,
  TabsApiLike,
  ToolBatchResult,
  ToolExecutionOutcome,
} from './types';

interface BatchEnv {
  readonly run: ActiveRunState;
  readonly state: LoopMutableState;
  readonly tabs: TabsApiLike;
  readonly hitlGate: HitlGate;
  readonly emit: (event: OrchestratorEvent) => void;
  readonly saveCheckpoint: PauseStatusCallback;
}

async function handleDomActuation(
  env: BatchEnv,
  hitlTarget: HitlTargetRef,
  call: Extract<
    ParsedToolCall,
    { tool: Exclude<DomActuateToolName, 'scroll'> }
  >,
  targetTabId: number,
  currentUrl: string,
  out: OutcomeBuilders,
): Promise<ToolExecutionOutcome> {
  const { run, emit } = env;
  const args = call.payload as Record<string, unknown>;
  const ref = typeof args.ref === 'string' ? args.ref : undefined;
  const hasRef = (s: PageSnapshot | undefined) =>
    !ref || (s?.elements.some((e) => e.ref === ref) ?? false);

  let baseline = run.lastSnapshots.get(targetTabId);
  if (!baseline || !hasRef(baseline)) {
    baseline = await run.driver.readPage(targetTabId);
    run.lastSnapshots.set(targetTabId, baseline);
    if (!hasRef(baseline))
      return out.fail(
        'REF_NOT_FOUND',
        `Element ref "${ref}" was not found in the current DOM snapshot.`,
      );
  }

  const pageUrl = baseline.url || currentUrl;
  const reqCtx = buildActionRequestContext(call.tool, args, pageUrl);
  const cls = classifyAction(
    buildLiveTargetMetadata(baseline, ref, call.tool, args, pageUrl),
    reqCtx,
  );
  const gate = await gateDomActionHitl(hitlTarget, cls, () =>
    run.lastSnapshots.delete(targetTabId),
  );
  if (!gate.proceed) return gate.outcome;

  const toctouAbort = await verifyLiveTargetBeforeActuate({
    run,
    tabId: targetTabId,
    tool: call.tool,
    ref,
    args,
    currentUrl,
    cls,
    reqCtx,
    out,
    emit,
  });
  if (toctouAbort) return toctouAbort;

  const rawReceipt = await run.driver.actuate(
    targetTabId,
    toActuatorCommand(call),
  );
  run.lastSnapshots.delete(targetTabId);
  return buildActuateOutcome(rawReceipt, call.tool, out, ref);
}

async function handleNavigate(
  run: ActiveRunState,
  hitlTarget: HitlTargetRef,
  call: Extract<ParsedToolCall, { tool: 'navigate' }>,
  targetTabId: number,
  currentUrl: string,
  out: OutcomeBuilders,
): Promise<ToolExecutionOutcome> {
  const destUrl = call.payload.url;
  const pre = failIfBlockedUrl(
    destUrl,
    run.domainPolicy,
    out,
    `Navigation to "${redactUrl(destUrl)}" blocked.`,
  );
  if (pre) return pre;

  const cls = classifyAction(
    { pageUrl: currentUrl, targetUrl: destUrl },
    { action: 'navigate', pageUrl: currentUrl, targetUrl: destUrl },
  );
  const gate = await gateNavigationHitl(hitlTarget, cls, destUrl, 'navigate');
  if (!gate.proceed) return gate.outcome;

  const navRes = await run.driver.navigate({
    tabId: targetTabId,
    url: destUrl,
    waitUntil: call.payload.waitUntil ?? 'complete',
  });
  run.lastSnapshots.delete(targetTabId);
  if (navRes.url && navRes.url !== 'about:blank') {
    const post = failIfBlockedUrl(
      navRes.url,
      run.domainPolicy,
      out,
      `Post-navigation URL "${redactUrl(navRes.url)}" is blocked by domain policy.`,
      targetTabId,
    );
    if (post) return post;
    recordKnownHttpUrl(run, navRes.url);
  }
  const safeNav = {
    url: redactUrl(navRes.url),
    title: redactText(navRes.title),
  };
  return out.ok(`Navigated to ${safeNav.url}.`, safeNav, {
    framedContent: run.promptFramer.framePageContext({
      url: navRes.url,
      title: navRes.title,
      toolReceipt: JSON.stringify(safeNav),
    }),
  });
}

async function executeValidatedTool(
  env: BatchEnv,
  call: ParsedToolCall,
  toolCallId: string,
  targetTabId: number,
): Promise<ToolExecutionOutcome> {
  const { run, state, tabs, hitlGate, saveCheckpoint } = env;
  const turn = state.turnCount;
  const hitlTarget: HitlTargetRef = {
    hitlGate,
    run,
    turn,
    toolCallId,
    tool: call.tool,
    tabId: targetTabId,
    onPauseStatus: saveCheckpoint,
  };
  const out = createOutcomeBuilders(
    run.promptFramer,
    toolCallId,
    turn,
    call.tool,
    targetTabId,
  );

  try {
    if (call.tool === 'ask_user')
      return await executeAskUserHitl(
        hitlTarget,
        call.payload.prompt,
        call.payload.reason,
      );
    if (call.tool === 'manage_tabs') {
      return await executeManageTabsCall(
        run,
        tabs,
        call,
        state,
        (cls, destUrl) =>
          gateNavigationHitl(hitlTarget, cls, destUrl, 'tab_create'),
        out,
      );
    }
    if (!run.attachedTabs.has(targetTabId))
      return out.fail(
        'TAB_NOT_ATTACHED',
        `Tab ${targetTabId} is not attached to this agent session.`,
      );

    const tab = await tabs.get(targetTabId);
    if (tab.incognito === true) run.hasIncognitoTab = true;
    const currentUrl = tab.url ?? '';
    if (
      call.tool !== 'navigate' &&
      currentUrl &&
      currentUrl !== 'about:blank'
    ) {
      const blocked = failIfBlockedUrl(
        currentUrl,
        run.domainPolicy,
        out,
        `Current tab URL is blocked by domain policy: ${redactUrl(currentUrl)}`,
      );
      if (blocked) return blocked;
    }

    switch (call.tool) {
      case 'read_page': {
        const snapshot = await run.driver.readPage(targetTabId, call.payload);
        run.lastSnapshots.set(targetTabId, snapshot);
        recordKnownHttpUrl(run, snapshot.url);
        return buildReadPageOutcome(snapshot, run.promptFramer, out);
      }
      case 'capture_view':
        return buildCaptureViewOutcome(
          await run.driver.captureView(targetTabId, call.payload),
          out,
        );
      case 'scroll':
        return buildActuateOutcome(
          await run.driver.actuate(targetTabId, toActuatorCommand(call)),
          'scroll',
          out,
        );
      case 'navigate':
        return await handleNavigate(
          run,
          hitlTarget,
          call,
          targetTabId,
          currentUrl,
          out,
        );
      case 'click':
      case 'type_text':
      case 'select_option':
      case 'press_key':
      case 'upload_file':
        return await handleDomActuation(
          env,
          hitlTarget,
          call,
          targetTabId,
          currentUrl,
          out,
        );
    }
  } catch (err) {
    if (run.abortController.signal.aborted)
      return out.fail('ABORTED', 'Aborted by user.', {
        abortReason: 'USER_ABORTED',
      });
    const code =
      (err as { rpcCode?: string; code?: string }).rpcCode ??
      (err as { code?: string }).code ??
      'EXECUTION_ERROR';
    return out.fail(code, getErrorMessage(err, 0));
  }
}

export async function dispatchTurnToolCalls(
  params: BatchEnv & {
    readonly toolCalls: readonly LlmToolCall[];
    readonly maxErrors: number;
    readonly maxNoEffect: number;
  },
): Promise<ToolBatchResult> {
  const { run, state, emit } = params;
  const pendingShots: Array<{ shot: ScreenshotResult; tabId: number }> = [];

  for (const toolCall of params.toolCalls) {
    if (run.abortController.signal.aborted)
      return {
        kind: 'abort',
        reason: 'USER_ABORTED',
        detail: 'Aborted before tool dispatch.',
      };
    const validation = parseAndValidateToolCall(
      toolCall.name,
      toolCall.argumentsJson,
      run.mode,
    );
    if (!validation.ok) {
      state.consecutiveErrors += 1;
      recordInvalidToolCall(
        run,
        state,
        toolCall,
        validation.code,
        validation.message,
        emit,
      );
      await params.saveCheckpoint('running');
      if (state.consecutiveErrors >= params.maxErrors) {
        return {
          kind: 'breaker',
          reason: 'CONSECUTIVE_ERRORS_EXCEEDED',
          detail: `Circuit breaker triggered: ${state.consecutiveErrors} consecutive tool errors.`,
        };
      }
      continue;
    }

    const targetTabId = validation.tabId ?? state.activeTabId;
    emit({
      type: 'tool_execution_start',
      sessionId: run.sessionId,
      turn: state.turnCount,
      tool: validation.tool,
      toolCallId: toolCall.id,
      tabId: targetTabId,
    });
    const outcome = await executeValidatedTool(
      params,
      validation.call,
      toolCall.id,
      targetTabId,
    );
    recordValidToolOutcome(
      run,
      state,
      toolCall.id,
      validation.tool,
      targetTabId,
      outcome,
      pendingShots,
      emit,
    );

    if (outcome.abortReason) {
      return outcome.abortReason === 'TARGET_CHANGED'
        ? {
            kind: 'abort',
            reason: 'TARGET_CHANGED',
            detail: outcome.receipt.summary,
            error: outcome.receipt.summary,
          }
        : {
            kind: 'abort',
            reason: 'USER_ABORTED',
            detail: 'Aborted during tool execution.',
          };
    }
    await params.saveCheckpoint('running');

    const limitCheck = evaluateOutcomeLimits(
      state,
      outcome,
      params.maxErrors,
      params.maxNoEffect,
    );
    if (limitCheck.kind === 'breaker') return limitCheck;
  }

  return { kind: 'ok', pendingShots };
}
