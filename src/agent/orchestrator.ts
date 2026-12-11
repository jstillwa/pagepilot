import { type Browser, browser } from 'wxt/browser';
import type { AgentMode, BrowserDriver } from '../driver/types';
import { createLlmClient, type LlmClient } from '../llm/client';
import type { DnrApiAdapter } from '../safety/dnr-policy';
import type { DomainPolicyConfig } from '../safety/domain-policy';
import { PromptFramer } from '../safety/prompt-framing';
import { VaultStore } from '../vault/vault-store';
import { HitlGate } from './hitl-gate';
import {
  clearSessionWithDriver,
  createFreshLoopContext,
  createRpcBrowserDriver,
  initializeRunStateAndTarget,
  resolveLlmTargetFromVault,
  syncModeWithDriver,
  tryStreamAssistantTurn,
} from './rpc-driver';
import { AgentSessionStore } from './session-store';
import {
  activateRunSessionGuards,
  adoptIdleAttachedTabs,
  attachTabToSession,
  createIsolatedContainerTab,
  reattachCheckpointTabs,
} from './tab-session';
import { dispatchTurnToolCalls } from './tool-dispatch';
import { getToolsForMode } from './tools';
import {
  appendScreenshotMessages,
  buildInitialTurnMessages,
  buildResumedLoopContext,
  createLoopHelpers,
  elideOldScreenshots,
} from './transcript';
import {
  type ActiveRunState,
  AgentRunActiveError,
  type ContainerTabOptions,
  type ContainerTabResult,
  type ContextualIdentitiesApiLike,
  createAgentId,
  DEFAULT_MAX_CONSECUTIVE_ERRORS,
  DEFAULT_MAX_NO_EFFECT_RETRIES,
  DEFAULT_MAX_TURNS,
  DEFAULT_SYSTEM_INSTRUCTIONS,
  type HitlDecision,
  type LoopContext,
  type LoopMutableState,
  type OrchestratorDependencies,
  type OrchestratorEvent,
  type ResumeParams,
  type RunParams,
  type RunResult,
} from './types';

export { buildLiveTargetMetadata, scrubDialogMessage } from './snapshot-bridge';
export { elideOldScreenshots, repairDanglingToolCalls } from './transcript';
export * from './types';
export { createRpcBrowserDriver, resolveLlmTargetFromVault };

export class AgentOrchestrator {
  private readonly customDriver?: BrowserDriver;
  private readonly vaultStore: VaultStore;
  private readonly sessionStore: AgentSessionStore;
  private readonly llmClient: LlmClient;
  private readonly tabs: NonNullable<OrchestratorDependencies['tabs']>;
  private readonly contextualIdentities: ContextualIdentitiesApiLike | null;
  private readonly dnrAdapter?: DnrApiAdapter;
  private readonly eventListeners = new Set<(e: OrchestratorEvent) => void>();
  private readonly hitlGate: HitlGate;
  private runActive = false;
  private currentRun: ActiveRunState | null = null;
  private readonly idleAttachedTabs = new Set<number>();

  constructor(deps: OrchestratorDependencies = {}) {
    this.customDriver = deps.driver;
    this.vaultStore = deps.vaultStore ?? new VaultStore();
    this.sessionStore = deps.sessionStore ?? new AgentSessionStore();
    this.llmClient = deps.llmClient ?? createLlmClient();
    this.tabs = deps.tabs ?? browser.tabs;
    this.contextualIdentities =
      deps.contextualIdentities !== undefined
        ? deps.contextualIdentities
        : ((
            browser as unknown as {
              contextualIdentities?: ContextualIdentitiesApiLike;
            }
          ).contextualIdentities ?? null);
    this.dnrAdapter = deps.dnr;
    if (deps.onEvent) this.eventListeners.add(deps.onEvent);
    this.hitlGate = new HitlGate(deps.onHitlRequest, (ev) => this.emit(ev));
  }

  subscribe(listener: (event: OrchestratorEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  private emit(event: OrchestratorEvent): void {
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // Listener errors must never destabilize the orchestration loop.
      }
    }
  }

  getAttachedTabs(): ReadonlySet<number> {
    return new Set(this.currentRun?.attachedTabs ?? this.idleAttachedTabs);
  }

  submitHitlDecision(requestId: string, decision: HitlDecision): boolean {
    return this.hitlGate.submitDecision(requestId, decision);
  }

  stop(reason = 'Aborted by user'): void {
    const run = this.currentRun;
    if (run && !run.abortController.signal.aborted) {
      run.abortController.abort(new Error(reason));
    }
    this.hitlGate.rejectAll(reason);
  }

  async setMode(mode: AgentMode): Promise<void> {
    const run = this.currentRun;
    if (!run) return;
    run.mode = mode;
    await syncModeWithDriver(mode, run.driver);
  }

  attachTab(
    tabId: number,
    policy?: DomainPolicyConfig,
  ): Promise<Browser.tabs.Tab> {
    return attachTabToSession(
      tabId,
      this.tabs,
      this.currentRun,
      this.idleAttachedTabs,
      policy ?? this.currentRun?.domainPolicy ?? {},
    );
  }

  createIsolatedContainerTab(
    options: ContainerTabOptions = {},
  ): Promise<ContainerTabResult> {
    return createIsolatedContainerTab(
      options,
      this.tabs,
      this.contextualIdentities,
      this.currentRun?.domainPolicy ?? {},
      (tabId, policy) => this.attachTab(tabId, policy),
    );
  }

  private async withRunLifecycle(
    fn: (setRun: (run: ActiveRunState) => void) => Promise<RunResult>,
  ): Promise<RunResult> {
    if (this.runActive) throw new AgentRunActiveError();
    this.runActive = true;
    let runState: ActiveRunState | null = null;
    try {
      return await fn((run) => {
        runState = run;
        this.currentRun = run;
      });
    } finally {
      if (runState)
        await clearSessionWithDriver((runState as ActiveRunState).driver);
      this.currentRun = null;
      this.runActive = false;
    }
  }

  private initSessionRun(
    sessionId: string,
    mode: AgentMode,
    options: RunParams | ResumeParams,
    setRun: (run: ActiveRunState) => void,
    promptFramer = new PromptFramer(),
    hasIncognitoTab?: boolean,
  ) {
    return initializeRunStateAndTarget({
      sessionId,
      mode,
      domainPolicy: options.domainPolicy ?? {},
      promptFramer,
      hasIncognitoTab,
      customDriver: this.customDriver,
      vaultStore: this.vaultStore,
      options,
      setRun,
    });
  }

  run(params: RunParams): Promise<RunResult> {
    return this.withRunLifecycle(async (setRun) => {
      const promptFramer = new PromptFramer();
      const { runState, target } = await this.initSessionRun(
        params.sessionId ?? createAgentId('sess'),
        params.mode ?? 'read',
        params,
        setRun,
        promptFramer,
      );
      await this.attachTab(params.tabId, runState.domainPolicy);
      await adoptIdleAttachedTabs(
        this.idleAttachedTabs,
        params.tabId,
        this.tabs,
        runState,
      );
      const initial = buildInitialTurnMessages(
        promptFramer,
        params.systemInstructions ?? DEFAULT_SYSTEM_INSTRUCTIONS,
        params.goal,
      );
      return this.executeLoop(
        runState,
        createFreshLoopContext(
          params.goal,
          params.tabId,
          target,
          initial,
          params,
        ),
      );
    });
  }

  resume(params: ResumeParams): Promise<RunResult> {
    return this.withRunLifecycle(async (setRun) => {
      const cp = await this.sessionStore.loadCheckpoint(params.sessionId);
      if (!cp)
        throw new Error(
          `No checkpoint found for session "${params.sessionId}".`,
        );
      const promptFramer = new PromptFramer(cp.promptNonce);
      const { runState, target } = await this.initSessionRun(
        cp.sessionId,
        params.mode ?? cp.mode,
        params,
        setRun,
        promptFramer,
        cp.hasIncognitoTab,
      );
      const activeTabId = await reattachCheckpointTabs(
        cp.attachedTabIds,
        cp.activeTabId,
        cp.sessionId,
        runState.domainPolicy,
        runState,
        (id, pol) => this.attachTab(id, pol),
      );
      return this.executeLoop(
        runState,
        buildResumedLoopContext({
          checkpoint: cp,
          activeTabId,
          target,
          promptFramer,
          options: params,
        }),
      );
    });
  }

  private async executeLoop(
    run: ActiveRunState,
    ctx: LoopContext,
  ): Promise<RunResult> {
    const maxTurns = ctx.options.maxTurns ?? DEFAULT_MAX_TURNS;
    const maxErrors =
      ctx.options.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_ERRORS;
    const maxNoEffect =
      ctx.options.maxNoEffectRetries ?? DEFAULT_MAX_NO_EFFECT_RETRIES;
    const state: LoopMutableState = {
      activeTabId: ctx.activeTabId,
      turnCount: ctx.initialTurnCount,
      consecutiveErrors: ctx.initialConsecutiveErrors,
      noEffectByRef: ctx.initialNoEffectByRef,
      messages: ctx.messages,
      messageTurns: ctx.messageTurns,
      receipts: ctx.receipts,
    };
    let finalText = '';
    const emit = (ev: OrchestratorEvent) => this.emit(ev);
    const { saveCp, finish, tripBreaker } = createLoopHelpers({
      sessionStore: this.sessionStore,
      run,
      goal: ctx.goal,
      createdAt: ctx.createdAt,
      state,
      getFinalText: () => finalText,
      emit,
    });
    const cleanupGuards = await activateRunSessionGuards(
      run,
      ctx.goal,
      ctx.resumed,
      this.dnrAdapter,
      this.tabs,
      emit,
    );
    try {
      while (true) {
        if (run.abortController.signal.aborted)
          return await finish(
            'aborted',
            'USER_ABORTED',
            'Run aborted by user.',
          );
        if (state.turnCount >= maxTurns)
          return await tripBreaker(
            'MAX_TURNS_EXCEEDED',
            `Circuit breaker triggered: reached max turns (${maxTurns}).`,
          );
        state.messages.splice(
          0,
          state.messages.length,
          ...elideOldScreenshots(
            state.messages,
            state.messageTurns,
            state.turnCount + 1,
          ),
        );

        const turnRes = await tryStreamAssistantTurn({
          llmClient: this.llmClient,
          run,
          target: ctx.target,
          state,
          tools: getToolsForMode(run.mode),
          options: ctx.options,
          emit,
        });
        if (!turnRes.ok) {
          return turnRes.aborted
            ? finish('aborted', 'USER_ABORTED', 'Stream aborted by user.')
            : finish(
                'error',
                'LLM_ERROR',
                turnRes.message,
                turnRes.message,
                turnRes.remediationHint,
              );
        }
        const { response } = turnRes;
        if (response.text) finalText = response.text;
        if (response.toolCalls.length === 0) {
          emit({
            type: 'turn_completed',
            sessionId: run.sessionId,
            turn: state.turnCount,
            finishReason: response.finishReason,
          });
          return await finish('completed', 'COMPLETED');
        }
        const batch = await dispatchTurnToolCalls({
          run,
          state,
          tabs: this.tabs,
          hitlGate: this.hitlGate,
          emit,
          toolCalls: response.toolCalls,
          maxErrors,
          maxNoEffect,
          saveCheckpoint: saveCp,
        });
        if (batch.kind === 'breaker')
          return await tripBreaker(batch.reason, batch.detail);
        if (batch.kind === 'abort')
          return await finish(
            'aborted',
            batch.reason,
            batch.detail,
            batch.error,
          );
        appendScreenshotMessages(
          state.messages,
          state.messageTurns,
          batch.pendingShots,
          state.turnCount,
        );
        emit({
          type: 'turn_completed',
          sessionId: run.sessionId,
          turn: state.turnCount,
          finishReason: response.finishReason,
        });
        await saveCp('running');
      }
    } finally {
      await cleanupGuards();
    }
  }
}
