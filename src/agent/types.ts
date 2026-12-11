import type { Browser } from 'wxt/browser';
import type {
  AgentMode,
  BrowserDriver,
  CompiledToolName,
  PageSnapshot,
  ScreenshotResult,
} from '../driver/types';
import type { LlmClient } from '../llm/client';
import type {
  LlmMessage,
  LlmProviderTarget,
  LlmResponse,
  LlmToolCall,
  MockScript,
} from '../llm/types';
import type { ProviderId } from '../providers/registry';
import type {
  ActionRiskReason,
  TargetSnapshot,
} from '../safety/action-classifier';
import type {
  BlockedNavigationEvent,
  DnrApiAdapter,
  DnrPolicyManager,
  TabsRedirectAdapter,
} from '../safety/dnr-policy';
import type {
  DomainPolicyConfig,
  DomainPolicyDecision,
} from '../safety/domain-policy';
import type { PromptFramer } from '../safety/prompt-framing';
import { CodedError } from '../shared/errors';
import type { VaultStore } from '../vault/vault-store';
import type {
  AgentRunStatus,
  AgentSessionStore,
  CheckpointToolReceipt,
  SaveCheckpointResult,
} from './session-store';

export const DEFAULT_MAX_TURNS = 20;
export const DEFAULT_MAX_CONSECUTIVE_ERRORS = 5;
export const DEFAULT_MAX_NO_EFFECT_RETRIES = 3;

export const DEFAULT_SYSTEM_INSTRUCTIONS = [
  'You are a browser-control agent operating inside a WebExtension Side Panel.',
  'Use only the provided tools. Inspect the page via read_page or capture_view before acting on elements.',
  'Never invent element refs. Cite only refs returned by read_page.',
  'If an action is rejected by the user or requires human takeover, respect the decision and explain clearly.',
].join('\n');

export type CircuitBreakerReason =
  | 'MAX_TURNS_EXCEEDED'
  | 'CONSECUTIVE_ERRORS_EXCEEDED'
  | 'NO_EFFECT_RETRIES_EXCEEDED';

export type StopReason =
  | CircuitBreakerReason
  | 'COMPLETED'
  | 'USER_ABORTED'
  | 'TARGET_CHANGED'
  | 'DOMAIN_BLOCKED'
  | 'RESTRICTED_SURFACE'
  | 'PERMISSION_DENIED'
  | 'LLM_ERROR';

export type HitlKind = 'confirm' | 'takeover' | 'ask_user';

export interface HitlRequest {
  readonly id: string;
  readonly sessionId: string;
  readonly kind: HitlKind;
  readonly tool: CompiledToolName;
  readonly tabId?: number;
  readonly reasons: readonly ActionRiskReason[];
  readonly summary: string;
  readonly prompt?: string;
  readonly target?: TargetSnapshot;
}

export interface HitlDecision {
  readonly approved: boolean;
  readonly reason?: string;
  readonly userResponse?: string;
}

export type OrchestratorEvent =
  | {
      type: 'run_started';
      sessionId: string;
      goal: string;
      mode: AgentMode;
      resumed: boolean;
      attachedTabIds: number[];
      hasIncognitoTab: boolean;
    }
  | { type: 'text_delta'; sessionId: string; turn: number; text: string }
  | { type: 'reasoning_delta'; sessionId: string; turn: number; text: string }
  | {
      type: 'tool_call_start';
      sessionId: string;
      turn: number;
      id: string;
      name: string;
    }
  | {
      type: 'tool_call_delta';
      sessionId: string;
      turn: number;
      id: string;
      argumentsDelta: string;
    }
  | {
      type: 'tool_call_done';
      sessionId: string;
      turn: number;
      toolCall: LlmToolCall;
    }
  | {
      type: 'tool_execution_start';
      sessionId: string;
      turn: number;
      tool: CompiledToolName;
      toolCallId: string;
      tabId?: number;
    }
  | {
      type: 'tool_execution_done';
      sessionId: string;
      turn: number;
      receipt: CheckpointToolReceipt;
    }
  | { type: 'hitl_required'; sessionId: string; request: HitlRequest }
  | {
      type: 'hitl_resolved';
      sessionId: string;
      requestId: string;
      decision: HitlDecision;
    }
  | {
      type: 'toctou_abort';
      sessionId: string;
      tool: CompiledToolName;
      ref: string;
      reason: string;
      changes: readonly string[];
    }
  | {
      type: 'circuit_breaker';
      sessionId: string;
      reason: CircuitBreakerReason;
      detail: string;
    }
  | {
      type: 'checkpoint_saved';
      sessionId: string;
      turn: number;
      result: SaveCheckpointResult;
    }
  | {
      type: 'turn_completed';
      sessionId: string;
      turn: number;
      finishReason: LlmResponse['finishReason'];
    }
  | {
      type: 'blocked_navigation';
      sessionId: string;
      event: BlockedNavigationEvent;
    }
  | {
      type: 'run_completed';
      sessionId: string;
      turnCount: number;
      finalText: string;
    }
  | {
      type: 'run_aborted';
      sessionId: string;
      stopReason: StopReason;
      detail: string;
    }
  | {
      type: 'run_error';
      sessionId: string;
      error: string;
      remediationHint?: string;
    };

export interface TabsApiLike extends TabsRedirectAdapter {
  get(tabId: number): Promise<Browser.tabs.Tab>;
  create(
    createProperties: Browser.tabs.CreateProperties & {
      cookieStoreId?: string;
    },
  ): Promise<Browser.tabs.Tab>;
  update(
    tabId: number,
    updateProperties: Browser.tabs.UpdateProperties,
  ): Promise<Browser.tabs.Tab | undefined>;
  onRemoved?: {
    addListener(callback: (tabId: number) => void): void;
    removeListener(callback: (tabId: number) => void): void;
  };
}

export interface ContextualIdentityLike {
  cookieStoreId: string;
  name: string;
  color: string;
  icon: string;
}

export interface ContextualIdentitiesApiLike {
  query(details: { name?: string }): Promise<ContextualIdentityLike[]>;
  create(details: {
    name: string;
    color: string;
    icon: string;
  }): Promise<ContextualIdentityLike>;
}

export interface ContainerTabOptions {
  readonly url?: string;
  readonly active?: boolean;
}

export interface ContainerTabResult {
  readonly tabId: number;
  readonly isolated: boolean;
  readonly cookieStoreId?: string;
  readonly incognito: boolean;
}

export interface RunBaseOptions {
  readonly mode?: AgentMode;
  readonly providerId?: ProviderId;
  readonly model?: string;
  readonly customBaseUrl?: string;
  readonly target?: LlmProviderTarget;
  readonly domainPolicy?: DomainPolicyConfig;
  readonly systemInstructions?: string;
  readonly maxTurns?: number;
  readonly maxConsecutiveErrors?: number;
  readonly maxNoEffectRetries?: number;
  readonly mockScript?: MockScript;
  readonly temperature?: number;
  readonly maxTokens?: number;
}

export interface RunParams extends RunBaseOptions {
  readonly sessionId?: string;
  readonly goal: string;
  readonly tabId: number;
}

export interface ResumeParams extends RunBaseOptions {
  readonly sessionId: string;
}

export interface RunResult {
  readonly sessionId: string;
  readonly status: AgentRunStatus;
  readonly stopReason: StopReason;
  readonly finalText: string;
  readonly turnCount: number;
  readonly receipts: readonly CheckpointToolReceipt[];
  readonly attachedTabIds: readonly number[];
  readonly hasIncognitoTab: boolean;
  readonly error?: string;
  readonly remediationHint?: string;
}

export interface OrchestratorDependencies {
  readonly driver?: BrowserDriver;
  readonly vaultStore?: VaultStore;
  readonly sessionStore?: AgentSessionStore;
  readonly llmClient?: LlmClient;
  readonly tabs?: TabsApiLike;
  readonly contextualIdentities?: ContextualIdentitiesApiLike | null;
  readonly dnr?: DnrApiAdapter;
  readonly onHitlRequest?: (
    request: HitlRequest,
  ) => Promise<HitlDecision> | HitlDecision;
  readonly onEvent?: (event: OrchestratorEvent) => void;
}

export class AgentRunActiveError extends CodedError<'RUN_ALREADY_ACTIVE'> {
  constructor(
    message = 'Another agent run is already active on this orchestrator instance.',
  ) {
    super('RUN_ALREADY_ACTIVE', message);
  }
}

export class AgentDomainBlockedError extends CodedError<'DOMAIN_BLOCKED'> {
  readonly decision: DomainPolicyDecision;
  constructor(decision: DomainPolicyDecision) {
    super(
      'DOMAIN_BLOCKED',
      decision.detail ?? `Blocked by domain policy: ${decision.reason}`,
    );
    this.decision = decision;
  }
}

export class AgentCredentialError extends CodedError<'MISSING_CREDENTIAL'> {
  constructor(message: string) {
    super('MISSING_CREDENTIAL', message);
  }
}

export interface ActiveRunState {
  readonly sessionId: string;
  mode: AgentMode;
  readonly domainPolicy: DomainPolicyConfig;
  readonly driver: BrowserDriver;
  readonly promptFramer: PromptFramer;
  readonly attachedTabs: Set<number>;
  readonly lastSnapshots: Map<number, PageSnapshot>;
  hasIncognitoTab: boolean;
  lastKnownUrl: string;
  readonly activeSecrets: string[];
  readonly getActiveSecrets: () => Promise<{
    readonly secrets: readonly string[];
    readonly complete: boolean;
  }>;
  readonly abortController: AbortController;
  dnrManager: DnrPolicyManager | null;
}

export interface ToolExecutionOutcome {
  readonly receipt: CheckpointToolReceipt;
  readonly framedContent: string;
  readonly screenshot?: ScreenshotResult;
  readonly noEffectRef?: string;
  readonly changedRef?: string;
  readonly countSkipError?: boolean;
  readonly abortReason?: 'TARGET_CHANGED' | 'USER_ABORTED';
}

export interface LoopContext {
  goal: string;
  activeTabId: number;
  resumed: boolean;
  target: LlmProviderTarget;
  messages: LlmMessage[];
  messageTurns: number[];
  receipts: CheckpointToolReceipt[];
  initialTurnCount: number;
  initialConsecutiveErrors: number;
  initialNoEffectByRef: Map<string, number>;
  createdAt: number;
  options: RunBaseOptions;
}

export interface LoopMutableState {
  activeTabId: number;
  turnCount: number;
  consecutiveErrors: number;
  readonly noEffectByRef: Map<string, number>;
  readonly messages: LlmMessage[];
  readonly messageTurns: number[];
  readonly receipts: CheckpointToolReceipt[];
}

export type ToolBatchResult =
  | {
      readonly kind: 'ok';
      readonly pendingShots: Array<{ shot: ScreenshotResult; tabId: number }>;
    }
  | {
      readonly kind: 'abort';
      readonly reason: StopReason;
      readonly detail: string;
      readonly error?: string;
    }
  | {
      readonly kind: 'breaker';
      readonly reason: CircuitBreakerReason;
      readonly detail: string;
    };

export type PauseStatusCallback = (status: AgentRunStatus) => Promise<void>;

export function createAgentId(prefix: string): string {
  return `${prefix}_${globalThis.crypto.randomUUID()}`;
}
