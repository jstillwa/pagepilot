import { type Browser, browser } from 'wxt/browser';
import {
  CONTROL_RPC_CHANNEL,
  RPC_CHANNEL,
  type SessionControlEnvelope,
} from '../background/rpc';
import type {
  ActionReceipt,
  ActuatorCommand,
  AgentMode,
  BrowserDriver,
  CompiledToolName,
  DistilledElement,
  DriverTabInfo,
  ManageTabsParams,
  ManageTabsResult,
  NavigateParams,
  PageSnapshot,
  ReadPageOptions,
  RpcResponse,
  ScreenshotOptions,
  ScreenshotResult,
} from '../driver/types';
import { createLlmClient, type LlmClient } from '../llm/client';
import {
  LlmError,
  type LlmImagePart,
  type LlmMessage,
  type LlmProviderTarget,
  type LlmRequest,
  type LlmResponse,
  type LlmToolCall,
  type LlmUserContentPart,
  type MockScript,
  stripDataUrlPrefix,
} from '../llm/types';
import {
  getProviderProfile,
  type ProviderId,
  resolveProviderBaseUrl,
} from '../providers/registry';
import {
  type ActionClassification,
  type ActionKind,
  type ActionRequestContext,
  type ActionRiskReason,
  classifyAction,
  type LiveTargetMetadata,
  type TargetSnapshot,
  verifyActionTarget,
} from '../safety/action-classifier';
import {
  type BlockedNavigationEvent,
  type DnrApiAdapter,
  DnrPolicyManager,
  type TabsRedirectAdapter,
  type WebNavigationCommittedEvent,
} from '../safety/dnr-policy';
import {
  type DomainPolicyConfig,
  type DomainPolicyDecision,
  evaluateDomainPolicy,
} from '../safety/domain-policy';
import { PromptFramer } from '../safety/prompt-framing';
import {
  redactReceipt,
  redactSnapshot,
  redactText,
  redactUrl,
  type SnapshotElement,
} from '../safety/redactor';
import { VaultStore, VaultUninitializedError } from '../vault/vault-store';
import {
  type AgentRunStatus,
  AgentSessionStore,
  type CheckpointToolReceipt,
  type SaveCheckpointResult,
  type SessionCheckpoint,
} from './session-store';
import {
  getToolsForMode,
  isCompiledToolName,
  parseAndValidateToolCall,
} from './tools';

export const DEFAULT_MAX_TURNS = 20;
export const DEFAULT_MAX_CONSECUTIVE_ERRORS = 5;
export const DEFAULT_MAX_NO_EFFECT_RETRIES = 3;

const DEFAULT_SYSTEM_INSTRUCTIONS = [
  'You are a browser-control agent operating inside a WebExtension Side Panel.',
  'Use only the provided tools. Inspect the page via read_page or capture_view before acting on elements.',
  'Never invent element refs. Cite only refs returned by read_page.',
  'If an action is rejected by the user or requires human takeover, respect the decision and explain clearly.',
].join('\n');

const DIALOG_SECRET_ASSIGNMENT_RE =
  /\b(password|passwd|passphrase|passcode|pin|secret|token|otp|totp|cvv|cvc|csc|api[_ -]?key|auth[_ -]?code|verification[_ -]?code|credential|recovery|seed|private[_ -]?key)\b\s*(?:is\b|:|=)[^\r\n]*/gi;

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
  | { type: 'run_error'; sessionId: string; error: string };

export interface TabsApiLike {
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
  remove(tabIds: number | number[]): Promise<void>;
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
}

export interface OrchestratorDependencies {
  readonly driver?: BrowserDriver;
  readonly vaultStore?: VaultStore;
  readonly sessionStore?: AgentSessionStore;
  readonly llmClient?: LlmClient;
  readonly tabs?: TabsApiLike;
  readonly contextualIdentities?: ContextualIdentitiesApiLike | null;
  readonly dnr?: DnrApiAdapter;
  readonly webNavigationOnCommitted?: WebNavigationCommittedEvent;
  readonly onHitlRequest?: (
    request: HitlRequest,
  ) => Promise<HitlDecision> | HitlDecision;
  readonly onEvent?: (event: OrchestratorEvent) => void;
}

export class AgentRunActiveError extends Error {
  readonly code = 'RUN_ALREADY_ACTIVE' as const;

  constructor(
    message = 'Another agent run is already active on this orchestrator instance.',
  ) {
    super(message);
    this.name = 'AgentRunActiveError';
  }
}

export class AgentDomainBlockedError extends Error {
  readonly code = 'DOMAIN_BLOCKED' as const;
  readonly decision: DomainPolicyDecision;

  constructor(decision: DomainPolicyDecision) {
    super(decision.detail ?? `Blocked by domain policy: ${decision.reason}`);
    this.name = 'AgentDomainBlockedError';
    this.decision = decision;
  }
}

export class AgentCredentialError extends Error {
  readonly code = 'MISSING_CREDENTIAL' as const;

  constructor(message: string) {
    super(message);
    this.name = 'AgentCredentialError';
  }
}

function createId(prefix: string): string {
  return `${prefix}_${globalThis.crypto.randomUUID()}`;
}

export function scrubDialogMessage(message: string): string {
  const scrubbed = message.replace(
    DIALOG_SECRET_ASSIGNMENT_RE,
    '$1: [REDACTED]',
  );
  return redactText(scrubbed);
}

/**
 * Pure helper that replaces image parts produced strictly before the most recent
 * prior turn (`msgTurn < currentTurn - 1`) with a concise text placeholder so
 * screenshots older than the previous turn never bloat LLM context.
 */
export function elideOldScreenshots(
  messages: readonly LlmMessage[],
  messageTurns: readonly number[],
  currentTurn: number,
): LlmMessage[] {
  const minKeptTurn = currentTurn - 1;
  return messages.map((msg, idx) => {
    if (msg.role !== 'user' || typeof msg.content === 'string') {
      return msg;
    }
    const msgTurn = messageTurns[idx] ?? 0;
    if (msgTurn >= minKeptTurn) {
      return msg;
    }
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
 * Repairs any assistant messages whose `toolCalls` lack matching `role: 'tool'`
 * responses (for example, checkpoints persisted during HITL pauses or mid-turn
 * aborts) so OpenAI/Anthropic wire adapters never reject resumed transcripts.
 */
export function repairDanglingToolCalls(
  messages: readonly LlmMessage[],
  messageTurns: readonly number[],
  promptFramer: PromptFramer,
): {
  messages: LlmMessage[];
  messageTurns: number[];
  repairedCount: number;
} {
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
        const toolMsg = messages[j];
        if (toolMsg?.role === 'tool') {
          answeredIds.add(toolMsg.toolCallId);
          nextMessages.push(toolMsg);
          nextTurns.push(messageTurns[j] ?? turn);
        }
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

function extractFrameUrl(
  snapshot: PageSnapshot | undefined,
  frameId: number | undefined,
): string | undefined {
  if (!snapshot || frameId === undefined) return snapshot?.url;
  const frame = snapshot.frames.find((f) => f.frameId === frameId);
  return frame?.url ?? snapshot.url;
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
  if (related.length === 0) return undefined;
  return related.join(' ').slice(0, 500);
}

export function buildLiveTargetMetadata(
  snapshot: PageSnapshot | undefined,
  ref: string | undefined,
  action: ActionKind,
  args: Record<string, unknown>,
  tabUrl: string,
): LiveTargetMetadata {
  const el = ref
    ? snapshot?.elements.find((candidate) => candidate.ref === ref)
    : undefined;
  const frameId = el?.frameId;
  const frameElements = snapshot
    ? snapshot.elements.filter((e) =>
        frameId !== undefined ? e.frameId === frameId : true,
      )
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

  const rawTargetUrl =
    typeof args.url === 'string'
      ? args.url
      : (el?.href ?? el?.formAction ?? undefined);

  return {
    ref: el?.ref ?? ref,
    tagName: el?.tag,
    role: el?.role,
    inputType: el?.inputType,
    autocomplete: el?.autocomplete,
    accessibleName: el?.name,
    placeholder: el?.placeholder,
    formAction: el?.formAction,
    formMethod: el?.formMethod,
    isSubmitControl,
    hasPasswordInput,
    hasPaymentInput,
    pageUrl: tabUrl || snapshot?.url,
    targetUrl: rawTargetUrl,
    nearbyText: collectNearbyText(snapshot, el),
    recordFingerprint: el?.recordFingerprint,
    frameUrl: extractFrameUrl(snapshot, frameId),
  };
}

function buildActionRequestContext(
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
  return {
    action: tool,
    pageUrl,
    targetUrl: typeof args.url === 'string' ? args.url : undefined,
    key,
  };
}

function toRedactedSnapshotPayload(snapshot: PageSnapshot): {
  tabId: number;
  url: string;
  title: string;
  skippedFrames: PageSnapshot['skippedFrames'];
  elements: SnapshotElement[];
  scrollContainers: PageSnapshot['frames'][number]['scrollContainers'];
  fileInputs: PageSnapshot['frames'][number]['fileInputs'];
} {
  const inputElements: SnapshotElement[] = snapshot.elements.map((el) => ({
    ref: el.ref,
    frameId: el.frameId,
    tagName: el.tag,
    role: el.role,
    inputType: el.inputType,
    autocomplete: el.autocomplete,
    accessibleName: el.name,
    placeholder: el.placeholder,
    value: el.value,
    href: el.href,
    formAction: el.formAction,
    rect: el.rect,
    checked: el.checked,
    selected: el.selected,
    disabled: el.disabled,
    expanded: el.expanded,
    required: el.required,
    readonly: el.readonly,
    options: el.options,
    virtualization: el.virtualization,
    sensitive: el.sensitive,
  }));

  const redacted = redactSnapshot(inputElements);
  return {
    tabId: snapshot.tabId,
    url: redactUrl(snapshot.url),
    title: redactText(snapshot.title),
    skippedFrames: snapshot.skippedFrames,
    elements: redacted.redacted,
    scrollContainers: snapshot.frames.flatMap((f) => f.scrollContainers),
    fileInputs: snapshot.frames.flatMap((f) => f.fileInputs),
  };
}

async function sendRpcMessage<T>(message: unknown): Promise<T> {
  const response = (await browser.runtime.sendMessage(
    message,
  )) as RpcResponse<T>;
  if (!response || typeof response !== 'object') {
    throw new Error('Background RPC returned an empty response.');
  }
  if (!response.ok) {
    const err = new Error(response.error.message);
    (err as Error & { rpcCode?: string }).rpcCode = response.error.code;
    throw err;
  }
  return response.result;
}

/**
 * Side-panel BrowserDriver proxy that routes tool calls to the background
 * RPC router (`byok:tool-rpc` / `byok:session-control`).
 */
export function createRpcBrowserDriver(
  sessionId: string,
  getMode: () => AgentMode,
): BrowserDriver & {
  setSessionMode: (mode: AgentMode) => Promise<void>;
} {
  const attached = new Set<number>();

  const callTool = async <T>(
    tool: CompiledToolName,
    tabId: number | undefined,
    payload: unknown,
  ): Promise<T> => {
    return sendRpcMessage<T>({
      channel: RPC_CHANNEL,
      id: createId('rpc'),
      sessionId,
      mode: getMode(),
      tool,
      tabId,
      payload,
    });
  };

  return {
    name: 'background-rpc',
    async setSessionMode(mode: AgentMode): Promise<void> {
      const envelope: SessionControlEnvelope = {
        channel: CONTROL_RPC_CHANNEL,
        id: createId('ctrl'),
        action: 'set_session_mode',
        sessionId,
        mode,
      };
      await sendRpcMessage(envelope);
    },
    async attachTab(tabId: number): Promise<void> {
      attached.add(tabId);
    },
    async detachTab(tabId: number): Promise<void> {
      attached.delete(tabId);
    },
    getAttachedTabs(): ReadonlySet<number> {
      return attached;
    },
    readPage(tabId: number, options?: ReadPageOptions): Promise<PageSnapshot> {
      return callTool<PageSnapshot>('read_page', tabId, options ?? {});
    },
    actuate(tabId: number, command: ActuatorCommand): Promise<ActionReceipt> {
      return callTool<ActionReceipt>(command.kind, tabId, command);
    },
    navigate(params: NavigateParams): Promise<{ url: string; title: string }> {
      return callTool<{ url: string; title: string }>(
        'navigate',
        params.tabId,
        {
          url: params.url,
          waitUntil: params.waitUntil,
        },
      );
    },
    manageTabs(params: ManageTabsParams): Promise<ManageTabsResult> {
      return callTool<ManageTabsResult>('manage_tabs', undefined, params);
    },
    captureView(
      tabId: number,
      options?: ScreenshotOptions,
    ): Promise<ScreenshotResult> {
      return callTool<ScreenshotResult>('capture_view', tabId, options ?? {});
    },
    async readDialogEvents(): Promise<[]> {
      return [];
    },
  };
}

export async function resolveLlmTargetFromVault(
  params: {
    providerId?: ProviderId;
    model?: string;
    customBaseUrl?: string;
    target?: LlmProviderTarget;
  },
  vaultStore: VaultStore,
): Promise<LlmProviderTarget> {
  if (params.target) {
    return params.target;
  }

  const providerId = params.providerId;
  if (!providerId) {
    throw new AgentCredentialError(
      'Either providerId or explicit LLM target is required.',
    );
  }

  const profile = getProviderProfile(providerId);
  if (providerId === 'mock') {
    return {
      wire: 'mock',
      baseUrl: '',
      model: params.model ?? profile.defaultModel,
      providerId: 'mock',
    };
  }

  let credential = null;
  try {
    credential = await vaultStore.getCredential(providerId);
  } catch (err) {
    if (err instanceof VaultUninitializedError && !profile.requiresApiKey) {
      credential = null;
    } else {
      throw err;
    }
  }

  if (profile.requiresApiKey && !credential?.apiKey) {
    throw new AgentCredentialError(
      `No API key stored for provider "${profile.name}".`,
    );
  }

  const baseUrl = resolveProviderBaseUrl(
    providerId,
    params.customBaseUrl ?? credential?.baseUrl,
  );
  const headers: Record<string, string> = {
    ...(credential?.headers ?? {}),
  };
  if (profile.authHeader === 'api-key' && credential?.apiKey) {
    headers['api-key'] = credential.apiKey;
  }

  return {
    wire: profile.wire,
    baseUrl,
    model: params.model ?? profile.defaultModel,
    ...(credential?.apiKey ? { apiKey: credential.apiKey } : {}),
    providerId,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  };
}

interface PendingHitlEntry {
  request: HitlRequest;
  resolve: (decision: HitlDecision) => void;
  reject: (err: Error) => void;
}

interface ActiveRunState {
  readonly sessionId: string;
  mode: AgentMode;
  readonly domainPolicy: DomainPolicyConfig;
  readonly driver: BrowserDriver;
  readonly promptFramer: PromptFramer;
  readonly attachedTabs: Set<number>;
  readonly lastSnapshots: Map<number, PageSnapshot>;
  hasIncognitoTab: boolean;
  lastKnownUrl: string;
  readonly abortController: AbortController;
  dnrManager: DnrPolicyManager | null;
}

export class AgentOrchestrator {
  private readonly customDriver?: BrowserDriver;
  private readonly vaultStore: VaultStore;
  private readonly sessionStore: AgentSessionStore;
  private readonly llmClient: LlmClient;
  private readonly tabs: TabsApiLike;
  private readonly contextualIdentities: ContextualIdentitiesApiLike | null;
  private readonly dnrAdapter?: DnrApiAdapter;
  private readonly webNavigationOnCommitted?: WebNavigationCommittedEvent;
  private readonly onHitlRequest?: OrchestratorDependencies['onHitlRequest'];
  private readonly eventListeners = new Set<(e: OrchestratorEvent) => void>();

  private runActive = false;
  private currentRun: ActiveRunState | null = null;
  private readonly idleAttachedTabs = new Set<number>();
  private readonly pendingHitl = new Map<string, PendingHitlEntry>();

  constructor(deps: OrchestratorDependencies = {}) {
    this.customDriver = deps.driver;
    this.vaultStore = deps.vaultStore ?? new VaultStore();
    this.sessionStore = deps.sessionStore ?? new AgentSessionStore();
    this.llmClient = deps.llmClient ?? createLlmClient();
    this.tabs = deps.tabs ?? browser.tabs;
    if (deps.contextualIdentities !== undefined) {
      this.contextualIdentities = deps.contextualIdentities;
    } else {
      const browserWithCi = browser as unknown as {
        contextualIdentities?: ContextualIdentitiesApiLike;
      };
      this.contextualIdentities = browserWithCi.contextualIdentities ?? null;
    }
    this.dnrAdapter = deps.dnr;
    this.webNavigationOnCommitted = deps.webNavigationOnCommitted;
    this.onHitlRequest = deps.onHitlRequest;
    if (deps.onEvent) {
      this.eventListeners.add(deps.onEvent);
    }
  }

  subscribe(listener: (event: OrchestratorEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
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
    const entry = this.pendingHitl.get(requestId);
    if (!entry) {
      return false;
    }
    this.pendingHitl.delete(requestId);
    this.emit({
      type: 'hitl_resolved',
      sessionId: entry.request.sessionId,
      requestId,
      decision,
    });
    entry.resolve(decision);
    return true;
  }

  stop(reason = 'Aborted by user'): void {
    const run = this.currentRun;
    if (run && !run.abortController.signal.aborted) {
      run.abortController.abort(new Error(reason));
    }
    for (const [reqId, entry] of this.pendingHitl.entries()) {
      this.pendingHitl.delete(reqId);
      entry.reject(new Error(reason));
    }
  }

  async setMode(mode: AgentMode): Promise<void> {
    const run = this.currentRun;
    if (!run) return;
    run.mode = mode;
    await this.syncModeWithDriver(mode, run.driver);
  }

  private async syncDnrTrackedTabs(run: ActiveRunState): Promise<void> {
    const dnr = run.dnrManager;
    if (!dnr) return;
    const tabIds = [...run.attachedTabs];
    await dnr.setTrackedTabIds(tabIds);
    if (tabIds.length > 0 && !dnr.isActive()) {
      await dnr.activate();
    }
  }

  async attachTab(
    tabId: number,
    policy?: DomainPolicyConfig,
  ): Promise<Browser.tabs.Tab> {
    const run = this.currentRun;
    const effectivePolicy = policy ?? run?.domainPolicy ?? {};
    const tab = await this.tabs.get(tabId);
    if (tab.url && tab.url !== 'about:blank') {
      const decision = evaluateDomainPolicy(tab.url, effectivePolicy);
      if (!decision.allowed) {
        throw new AgentDomainBlockedError(decision);
      }
    }
    if (run) {
      if (tab.incognito === true) {
        run.hasIncognitoTab = true;
      }
      if (tab.url && /^https?:\/\//i.test(tab.url)) {
        run.lastKnownUrl = tab.url;
      }
      run.attachedTabs.add(tabId);
      await run.driver.attachTab(tabId);
      await this.syncDnrTrackedTabs(run);
    } else {
      this.idleAttachedTabs.add(tabId);
    }
    return tab;
  }

  async detachTab(tabId: number): Promise<void> {
    const run = this.currentRun;
    if (run) {
      run.attachedTabs.delete(tabId);
      run.lastSnapshots.delete(tabId);
      await run.driver.detachTab(tabId).catch(() => {});
      await this.syncDnrTrackedTabs(run);
    } else {
      this.idleAttachedTabs.delete(tabId);
    }
  }

  /**
   * Optional Firefox contextualIdentities helper: creates or reuses an isolated
   * container tab when available and attaches it to the explicit tab set.
   */
  async createIsolatedContainerTab(
    options: ContainerTabOptions = {},
  ): Promise<ContainerTabResult> {
    const effectivePolicy = this.currentRun?.domainPolicy ?? {};
    if (options.url && options.url !== 'about:blank') {
      const decision = evaluateDomainPolicy(options.url, effectivePolicy);
      if (!decision.allowed) {
        throw new AgentDomainBlockedError(decision);
      }
    }

    const ci = this.contextualIdentities;
    if (ci) {
      const containerName = 'BYOK Agent';
      const existing = await ci.query({ name: containerName });
      const identity =
        existing[0] ??
        (await ci.create({
          name: containerName,
          color: 'blue',
          icon: 'circle',
        }));

      const created = await this.tabs.create({
        url: options.url,
        active: options.active ?? true,
        cookieStoreId: identity.cookieStoreId,
      });
      const tabId = created.id ?? -1;
      if (tabId < 0) {
        throw new Error('Failed to create isolated container tab.');
      }
      await this.attachTab(tabId, effectivePolicy);
      return {
        tabId,
        isolated: true,
        cookieStoreId: identity.cookieStoreId,
        incognito: Boolean(created.incognito),
      };
    }

    const created = await this.tabs.create({
      url: options.url,
      active: options.active ?? true,
    });
    const tabId = created.id ?? -1;
    if (tabId < 0) {
      throw new Error('Failed to create browser tab.');
    }
    await this.attachTab(tabId, effectivePolicy);
    return {
      tabId,
      isolated: false,
      incognito: Boolean(created.incognito),
    };
  }

  private getOrCreateDriver(
    sessionId: string,
    run: ActiveRunState,
  ): BrowserDriver {
    if (this.customDriver) {
      return this.customDriver;
    }
    return createRpcBrowserDriver(sessionId, () => run.mode);
  }

  private async syncModeWithDriver(
    mode: AgentMode,
    driver: BrowserDriver,
  ): Promise<void> {
    if (
      'setSessionMode' in driver &&
      typeof (driver as { setSessionMode?: (m: AgentMode) => Promise<void> })
        .setSessionMode === 'function'
    ) {
      await (
        driver as { setSessionMode: (m: AgentMode) => Promise<void> }
      ).setSessionMode(mode);
    }
  }

  private async requestHitl(
    request: HitlRequest,
    signal: AbortSignal,
  ): Promise<HitlDecision> {
    if (signal.aborted) {
      throw new Error('Run aborted before HITL prompt.');
    }

    if (this.onHitlRequest) {
      this.emit({
        type: 'hitl_required',
        sessionId: request.sessionId,
        request,
      });
      const decision = await this.onHitlRequest(request);
      this.emit({
        type: 'hitl_resolved',
        sessionId: request.sessionId,
        requestId: request.id,
        decision,
      });
      return decision;
    }

    return new Promise<HitlDecision>((resolve, reject) => {
      const onAbort = () => {
        this.pendingHitl.delete(request.id);
        reject(new Error('Aborted while awaiting user action.'));
      };
      signal.addEventListener('abort', onAbort, { once: true });

      this.pendingHitl.set(request.id, {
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

  async run(params: RunParams): Promise<RunResult> {
    if (this.runActive) {
      throw new AgentRunActiveError();
    }
    this.runActive = true;

    try {
      const sessionId = params.sessionId ?? createId('sess');
      const mode: AgentMode = params.mode ?? 'read';
      const domainPolicy = params.domainPolicy ?? {};
      const promptFramer = new PromptFramer();
      const systemInstructions =
        params.systemInstructions ?? DEFAULT_SYSTEM_INSTRUCTIONS;
      const systemPrompt = `${systemInstructions.trim()}\n\n${promptFramer.buildSystemGuardrail()}`;
      const userPrompt = `USER GOAL (IMMUTABLE):\n${params.goal.trim()}`;

      const runState: ActiveRunState = {
        sessionId,
        mode,
        domainPolicy,
        driver: this.customDriver as BrowserDriver,
        promptFramer,
        attachedTabs: new Set<number>(),
        lastSnapshots: new Map<number, PageSnapshot>(),
        hasIncognitoTab: false,
        lastKnownUrl: '',
        abortController: new AbortController(),
        dnrManager: null,
      };
      (runState as { driver: BrowserDriver }).driver = this.getOrCreateDriver(
        sessionId,
        runState,
      );
      this.currentRun = runState;

      const target = await resolveLlmTargetFromVault(
        {
          providerId: params.providerId,
          model: params.model,
          customBaseUrl: params.customBaseUrl,
          target: params.target,
        },
        this.vaultStore,
      );

      await this.syncModeWithDriver(mode, runState.driver);
      await this.attachTab(params.tabId, domainPolicy);

      return await this.executeLoop(runState, {
        goal: params.goal,
        activeTabId: params.tabId,
        resumed: false,
        target,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        messageTurns: [0, 0],
        receipts: [],
        initialTurnCount: 0,
        initialConsecutiveErrors: 0,
        initialNoEffectByRef: new Map(),
        createdAt: Date.now(),
        options: params,
      });
    } finally {
      this.currentRun = null;
      this.runActive = false;
    }
  }

  async resume(params: ResumeParams): Promise<RunResult> {
    if (this.runActive) {
      throw new AgentRunActiveError();
    }
    this.runActive = true;

    try {
      const checkpoint = await this.sessionStore.loadCheckpoint(
        params.sessionId,
      );
      if (!checkpoint) {
        throw new Error(
          `No checkpoint found for session "${params.sessionId}".`,
        );
      }

      const mode: AgentMode = params.mode ?? checkpoint.mode;
      const domainPolicy = params.domainPolicy ?? {};
      const promptFramer = new PromptFramer(checkpoint.promptNonce);

      const runState: ActiveRunState = {
        sessionId: checkpoint.sessionId,
        mode,
        domainPolicy,
        driver: this.customDriver as BrowserDriver,
        promptFramer,
        attachedTabs: new Set<number>(),
        lastSnapshots: new Map<number, PageSnapshot>(),
        hasIncognitoTab: checkpoint.hasIncognitoTab,
        lastKnownUrl: '',
        abortController: new AbortController(),
        dnrManager: null,
      };
      (runState as { driver: BrowserDriver }).driver = this.getOrCreateDriver(
        checkpoint.sessionId,
        runState,
      );
      this.currentRun = runState;

      const target = await resolveLlmTargetFromVault(
        {
          providerId: params.providerId,
          model: params.model,
          customBaseUrl: params.customBaseUrl,
          target: params.target,
        },
        this.vaultStore,
      );

      await this.syncModeWithDriver(mode, runState.driver);

      for (const tabId of checkpoint.attachedTabIds) {
        try {
          await this.attachTab(tabId, domainPolicy);
        } catch (err) {
          if (err instanceof AgentDomainBlockedError) {
            throw err;
          }
          // Tab may have been closed before resume.
        }
      }

      const activeTabId =
        checkpoint.activeTabId !== undefined &&
        runState.attachedTabs.has(checkpoint.activeTabId)
          ? checkpoint.activeTabId
          : Array.from(runState.attachedTabs)[0];

      if (activeTabId === undefined) {
        throw new Error(
          `Cannot resume session "${checkpoint.sessionId}": no attached tabs remain open.`,
        );
      }

      const rawMessages = [...checkpoint.messages];
      if (params.systemInstructions && rawMessages[0]?.role === 'system') {
        rawMessages[0] = {
          role: 'system',
          content: `${params.systemInstructions.trim()}\n\n${promptFramer.buildSystemGuardrail()}`,
        };
      }
      const rawTurns =
        checkpoint.messageTurns.length === rawMessages.length
          ? [...checkpoint.messageTurns]
          : rawMessages.map(() => 0);

      const repaired = repairDanglingToolCalls(
        rawMessages,
        rawTurns,
        promptFramer,
      );

      return await this.executeLoop(runState, {
        goal: checkpoint.goal,
        activeTabId,
        resumed: true,
        target,
        messages: repaired.messages,
        messageTurns: repaired.messageTurns,
        receipts: [...checkpoint.receipts],
        initialTurnCount: checkpoint.turnCount,
        initialConsecutiveErrors: checkpoint.consecutiveErrors,
        initialNoEffectByRef: new Map(Object.entries(checkpoint.noEffectByRef)),
        createdAt: checkpoint.createdAt,
        options: params,
      });
    } finally {
      this.currentRun = null;
      this.runActive = false;
    }
  }

  private async executeLoop(
    run: ActiveRunState,
    ctx: {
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
    },
  ): Promise<RunResult> {
    const maxTurns = ctx.options.maxTurns ?? DEFAULT_MAX_TURNS;
    const maxConsecutiveErrors =
      ctx.options.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_ERRORS;
    const maxNoEffectRetries =
      ctx.options.maxNoEffectRetries ?? DEFAULT_MAX_NO_EFFECT_RETRIES;

    let activeTabId = ctx.activeTabId;
    let turnCount = ctx.initialTurnCount;
    let consecutiveErrors = ctx.initialConsecutiveErrors;
    const noEffectByRef = ctx.initialNoEffectByRef;
    const messages = ctx.messages;
    const messageTurns = ctx.messageTurns;
    const receipts = ctx.receipts;
    let finalText = '';

    const saveCheckpoint = async (
      status: AgentRunStatus,
      turnForEvent: number,
      stopReason?: string,
    ): Promise<void> => {
      const noEffectRecord: Record<string, number> = {};
      for (const [k, v] of noEffectByRef.entries()) {
        noEffectRecord[k] = v;
      }
      const checkpoint: SessionCheckpoint = {
        sessionId: run.sessionId,
        goal: ctx.goal,
        mode: run.mode,
        status,
        attachedTabIds: Array.from(run.attachedTabs),
        activeTabId,
        hasIncognitoTab: run.hasIncognitoTab,
        turnCount,
        consecutiveErrors,
        noEffectByRef: noEffectRecord,
        messages,
        messageTurns,
        receipts,
        promptNonce: run.promptFramer.nonce,
        ...(stopReason ? { stopReason } : {}),
        createdAt: ctx.createdAt,
        updatedAt: Date.now(),
      };
      const result = await this.sessionStore.saveCheckpoint(checkpoint);
      this.emit({
        type: 'checkpoint_saved',
        sessionId: run.sessionId,
        turn: turnForEvent,
        result,
      });
    };

    const finish = async (
      status: AgentRunStatus,
      stopReason: StopReason,
      detail?: string,
      error?: string,
    ): Promise<RunResult> => {
      await saveCheckpoint(status, turnCount, stopReason);
      if (status === 'completed') {
        this.emit({
          type: 'run_completed',
          sessionId: run.sessionId,
          turnCount,
          finalText,
        });
      } else if (status === 'error') {
        this.emit({
          type: 'run_error',
          sessionId: run.sessionId,
          error: error ?? detail ?? 'Agent run error',
        });
      } else {
        this.emit({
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
        turnCount,
        receipts,
        attachedTabIds: Array.from(run.attachedTabs),
        hasIncognitoTab: run.hasIncognitoTab,
        ...(error !== undefined ? { error } : {}),
      };
    };

    const tripCircuitBreaker = async (
      reason: CircuitBreakerReason,
      detail: string,
    ): Promise<RunResult> => {
      this.emit({
        type: 'circuit_breaker',
        sessionId: run.sessionId,
        reason,
        detail,
      });
      return finish('aborted', reason, detail);
    };

    const dnrManager =
      run.attachedTabs.size > 0
        ? new DnrPolicyManager(run.domainPolicy, {
            tabIds: Array.from(run.attachedTabs),
            dnr: this.dnrAdapter,
            webNavigationOnCommitted: this.webNavigationOnCommitted,
            tabs: this.tabs as unknown as TabsRedirectAdapter,
            onBlockedNavigation: (event) => {
              this.emit({
                type: 'blocked_navigation',
                sessionId: run.sessionId,
                event,
              });
            },
          })
        : null;
    run.dnrManager = dnrManager;

    const tabRemovedListener = (removedTabId: number) => {
      if (run.attachedTabs.has(removedTabId)) {
        run.attachedTabs.delete(removedTabId);
        run.lastSnapshots.delete(removedTabId);
        void this.syncDnrTrackedTabs(run).catch(() => {});
      }
    };
    this.tabs.onRemoved?.addListener(tabRemovedListener);

    try {
      if (dnrManager) {
        await dnrManager.activate();
      }

      this.emit({
        type: 'run_started',
        sessionId: run.sessionId,
        goal: ctx.goal,
        mode: run.mode,
        resumed: ctx.resumed,
        attachedTabIds: Array.from(run.attachedTabs),
        hasIncognitoTab: run.hasIncognitoTab,
      });

      while (true) {
        if (run.abortController.signal.aborted) {
          return await finish(
            'aborted',
            'USER_ABORTED',
            'Run aborted by user.',
          );
        }

        if (turnCount >= maxTurns) {
          return await tripCircuitBreaker(
            'MAX_TURNS_EXCEEDED',
            `Circuit breaker triggered: reached max turns (${maxTurns}).`,
          );
        }

        const nextTurn = turnCount + 1;
        const elidedMessages = elideOldScreenshots(
          messages,
          messageTurns,
          nextTurn,
        );
        messages.splice(0, messages.length, ...elidedMessages);

        const request: LlmRequest = {
          target: ctx.target,
          messages,
          tools: getToolsForMode(run.mode),
          temperature: ctx.options.temperature,
          maxTokens: ctx.options.maxTokens,
          signal: run.abortController.signal,
          ...(ctx.options.mockScript
            ? { mockScript: ctx.options.mockScript }
            : {}),
        };

        let response: LlmResponse | undefined;
        try {
          for await (const event of this.llmClient.stream(request)) {
            switch (event.type) {
              case 'text_delta':
                this.emit({
                  type: 'text_delta',
                  sessionId: run.sessionId,
                  turn: nextTurn,
                  text: event.text,
                });
                break;
              case 'reasoning_delta':
                this.emit({
                  type: 'reasoning_delta',
                  sessionId: run.sessionId,
                  turn: nextTurn,
                  text: event.text,
                });
                break;
              case 'tool_call_start':
                this.emit({
                  type: 'tool_call_start',
                  sessionId: run.sessionId,
                  turn: nextTurn,
                  id: event.id,
                  name: event.name,
                });
                break;
              case 'tool_call_delta':
                this.emit({
                  type: 'tool_call_delta',
                  sessionId: run.sessionId,
                  turn: nextTurn,
                  id: event.id,
                  argumentsDelta: event.argumentsDelta,
                });
                break;
              case 'tool_call_done':
                this.emit({
                  type: 'tool_call_done',
                  sessionId: run.sessionId,
                  turn: nextTurn,
                  toolCall: event.toolCall,
                });
                break;
              case 'done':
                response = event.response;
                break;
            }
          }
        } catch (err) {
          if (
            run.abortController.signal.aborted ||
            (err instanceof LlmError && err.code === 'ABORTED')
          ) {
            return await finish(
              'aborted',
              'USER_ABORTED',
              'Stream aborted by user.',
            );
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          return await finish('error', 'LLM_ERROR', errMsg, errMsg);
        }

        if (!response) {
          throw new Error('LLM stream ended without a final response.');
        }

        turnCount = nextTurn;
        if (response.text) {
          finalText = response.text;
        }

        messages.push({
          role: 'assistant',
          content: response.text,
          ...(response.reasoning ? { reasoning: response.reasoning } : {}),
          ...(response.toolCalls.length > 0
            ? { toolCalls: response.toolCalls }
            : {}),
        });
        messageTurns.push(turnCount);

        if (response.toolCalls.length === 0) {
          this.emit({
            type: 'turn_completed',
            sessionId: run.sessionId,
            turn: turnCount,
            finishReason: response.finishReason,
          });
          return await finish('completed', 'COMPLETED');
        }

        const pendingScreenshots: Array<{
          shot: ScreenshotResult;
          tabId: number;
        }> = [];

        for (const toolCall of response.toolCalls) {
          if (run.abortController.signal.aborted) {
            return await finish(
              'aborted',
              'USER_ABORTED',
              'Aborted before tool dispatch.',
            );
          }

          const validation = parseAndValidateToolCall(
            toolCall.name,
            toolCall.argumentsJson,
            run.mode,
          );

          if (!validation.ok) {
            consecutiveErrors += 1;
            const errReceipt: CheckpointToolReceipt = {
              id: toolCall.id,
              turn: turnCount,
              tool: isCompiledToolName(toolCall.name)
                ? toolCall.name
                : 'read_page',
              ok: false,
              summary: validation.message,
              errorCode: validation.code,
              timestamp: Date.now(),
            };
            receipts.push(errReceipt);
            messages.push({
              role: 'tool',
              toolCallId: toolCall.id,
              toolName: toolCall.name,
              isError: true,
              content: run.promptFramer.frameUntrusted(
                'tool_receipt',
                JSON.stringify({
                  ok: false,
                  errorCode: validation.code,
                  message: validation.message,
                }),
              ),
            });
            messageTurns.push(turnCount);
            await saveCheckpoint('running', turnCount);

            if (consecutiveErrors >= maxConsecutiveErrors) {
              return await tripCircuitBreaker(
                'CONSECUTIVE_ERRORS_EXCEEDED',
                `Circuit breaker triggered: ${consecutiveErrors} consecutive tool errors.`,
              );
            }
            continue;
          }

          const tool = validation.tool;
          const args = validation.args;
          const targetTabId = validation.tabId ?? activeTabId;

          this.emit({
            type: 'tool_execution_start',
            sessionId: run.sessionId,
            turn: turnCount,
            tool,
            toolCallId: toolCall.id,
            tabId: targetTabId,
          });

          const outcome = await this.executeValidatedTool(run, {
            turn: turnCount,
            toolCallId: toolCall.id,
            tool,
            args,
            targetTabId,
            activeTabId,
            onUpdateActiveTab: (newTabId) => {
              activeTabId = newTabId;
            },
            onPauseStatus: async (status) => {
              await saveCheckpoint(status, turnCount);
            },
          });

          if (outcome.screenshot) {
            pendingScreenshots.push({
              shot: outcome.screenshot,
              tabId: targetTabId,
            });
          }

          receipts.push(outcome.receipt);
          messages.push({
            role: 'tool',
            toolCallId: toolCall.id,
            toolName: tool,
            isError: !outcome.receipt.ok,
            content: outcome.framedContent,
          });
          messageTurns.push(turnCount);

          this.emit({
            type: 'tool_execution_done',
            sessionId: run.sessionId,
            turn: turnCount,
            receipt: outcome.receipt,
          });

          if (outcome.abortReason === 'TARGET_CHANGED') {
            return await finish(
              'aborted',
              'TARGET_CHANGED',
              outcome.receipt.summary,
              outcome.receipt.summary,
            );
          }

          if (outcome.abortReason === 'USER_ABORTED') {
            return await finish(
              'aborted',
              'USER_ABORTED',
              'Aborted during tool execution.',
            );
          }

          await saveCheckpoint('running', turnCount);

          if (!outcome.receipt.ok && !outcome.countSkipError) {
            consecutiveErrors += 1;
          } else if (outcome.receipt.ok) {
            consecutiveErrors = 0;
          }

          if (consecutiveErrors >= maxConsecutiveErrors) {
            return await tripCircuitBreaker(
              'CONSECUTIVE_ERRORS_EXCEEDED',
              `Circuit breaker triggered: ${consecutiveErrors} consecutive tool errors.`,
            );
          }

          if (outcome.noEffectRef) {
            const nextNoEffect =
              (noEffectByRef.get(outcome.noEffectRef) ?? 0) + 1;
            noEffectByRef.set(outcome.noEffectRef, nextNoEffect);
            if (nextNoEffect >= maxNoEffectRetries) {
              return await tripCircuitBreaker(
                'NO_EFFECT_RETRIES_EXCEEDED',
                `Circuit breaker triggered: ${nextNoEffect} consecutive no-effect retries on ref "${outcome.noEffectRef}".`,
              );
            }
          } else if (outcome.changedRef) {
            noEffectByRef.delete(outcome.changedRef);
          }
        }

        for (const item of pendingScreenshots) {
          const imagePart: LlmImagePart = {
            type: 'image',
            mediaType: item.shot.mimeType,
            data: stripDataUrlPrefix(item.shot.dataUrl),
            detail: 'high',
          };
          messages.push({
            role: 'user',
            content: [
              {
                type: 'text',
                text: `Viewport screenshot for tab ${item.tabId} (${item.shot.width}x${item.shot.height}, scale=${item.shot.scale}, inverseScale=${item.shot.inverseScale}, maskedRectCount=${item.shot.maskedRectCount}).`,
              },
              imagePart,
            ],
          });
          messageTurns.push(turnCount);
        }

        this.emit({
          type: 'turn_completed',
          sessionId: run.sessionId,
          turn: turnCount,
          finishReason: response.finishReason,
        });
        await saveCheckpoint('running', turnCount);
      }
    } finally {
      this.tabs.onRemoved?.removeListener(tabRemovedListener);
      if (dnrManager) {
        await dnrManager.deactivate().catch(() => {});
      }
      run.dnrManager = null;
    }
  }

  private async resolveActiveTabUrl(
    run: ActiveRunState,
    activeTabId: number,
  ): Promise<string> {
    if (run.attachedTabs.has(activeTabId)) {
      try {
        const tab = await this.tabs.get(activeTabId);
        if (tab.incognito === true) {
          run.hasIncognitoTab = true;
        }
        if (tab.url) {
          if (/^https?:\/\//i.test(tab.url)) {
            run.lastKnownUrl = tab.url;
          }
          return tab.url;
        }
      } catch {
        // Fall through to cached snapshot URL if tab lookup fails.
      }
    }
    const cachedUrl = run.lastSnapshots.get(activeTabId)?.url ?? '';
    if (cachedUrl && /^https?:\/\//i.test(cachedUrl)) {
      run.lastKnownUrl = cachedUrl;
    }
    return cachedUrl;
  }

  private async executeValidatedTool(
    run: ActiveRunState,
    params: {
      turn: number;
      toolCallId: string;
      tool: CompiledToolName;
      args: Record<string, unknown>;
      targetTabId: number;
      activeTabId: number;
      onUpdateActiveTab: (newTabId: number) => void;
      onPauseStatus: (status: AgentRunStatus) => Promise<void>;
    },
  ): Promise<{
    receipt: CheckpointToolReceipt;
    framedContent: string;
    screenshot?: ScreenshotResult;
    noEffectRef?: string;
    changedRef?: string;
    countSkipError?: boolean;
    abortReason?: 'TARGET_CHANGED' | 'USER_ABORTED';
  }> {
    const { turn, toolCallId, tool, args, targetTabId, activeTabId } = params;
    const { driver, domainPolicy, promptFramer } = run;
    const signal = run.abortController.signal;

    const makeErrorOutcome = (
      errorCode: string,
      message: string,
      opts: {
        countSkipError?: boolean;
        abortReason?: 'TARGET_CHANGED' | 'USER_ABORTED';
      } = {},
    ) => {
      const receipt: CheckpointToolReceipt = {
        id: toolCallId,
        turn,
        tool,
        tabId: targetTabId,
        ok: false,
        summary: redactText(message),
        errorCode,
        timestamp: Date.now(),
      };
      return {
        receipt,
        framedContent: promptFramer.frameUntrusted(
          'tool_receipt',
          JSON.stringify({
            ok: false,
            errorCode,
            message: redactText(message),
          }),
        ),
        ...opts,
      };
    };

    const handleNavigationHitl = async (
      classification: ActionClassification,
      destUrl: string,
      confirmSummary: string,
      rejectMessage: string,
    ): Promise<
      | { proceed: true }
      | { proceed: false; outcome: ReturnType<typeof makeErrorOutcome> }
    > => {
      if (classification.level === 'takeover') {
        await params.onPauseStatus('awaiting_takeover');
        const hitl = await this.requestHitl(
          {
            id: createId('hitl'),
            sessionId: run.sessionId,
            kind: 'takeover',
            tool,
            tabId: targetTabId,
            reasons: classification.reasons,
            summary: classification.summary,
            target: classification.snapshot,
          },
          signal,
        );
        if (!hitl.approved) {
          return {
            proceed: false,
            outcome: makeErrorOutcome(
              'USER_REJECTED',
              hitl.reason ?? 'User cancelled takeover.',
              { countSkipError: true },
            ),
          };
        }
        const takeoverMsg = {
          ok: true,
          takeoverCompleted: true,
          targetUrl: redactUrl(destUrl),
          note: 'Human takeover completed. Call read_page to inspect the current state.',
        };
        return {
          proceed: false,
          outcome: {
            receipt: {
              id: toolCallId,
              turn,
              tool,
              tabId: targetTabId,
              ok: true,
              summary: 'Human takeover completed.',
              data: takeoverMsg,
              timestamp: Date.now(),
            },
            framedContent: promptFramer.frameUntrusted(
              'tool_receipt',
              JSON.stringify(takeoverMsg),
            ),
          },
        };
      }

      if (classification.level === 'confirm') {
        await params.onPauseStatus('awaiting_confirmation');
        const hitl = await this.requestHitl(
          {
            id: createId('hitl'),
            sessionId: run.sessionId,
            kind: 'confirm',
            tool,
            tabId: targetTabId,
            reasons: classification.reasons,
            summary: confirmSummary,
            target: classification.snapshot,
          },
          signal,
        );
        if (!hitl.approved) {
          return {
            proceed: false,
            outcome: makeErrorOutcome(
              'USER_REJECTED',
              hitl.reason ?? rejectMessage,
              { countSkipError: true },
            ),
          };
        }
      }

      return { proceed: true };
    };

    try {
      if (tool === 'ask_user') {
        const promptText = String(args.prompt);
        const reason =
          typeof args.reason === 'string'
            ? args.reason
            : 'Agent requested user guidance';
        await params.onPauseStatus('awaiting_user_input');
        const decision = await this.requestHitl(
          {
            id: createId('hitl'),
            sessionId: run.sessionId,
            kind: 'ask_user',
            tool: 'ask_user',
            tabId: targetTabId,
            reasons: [],
            summary: reason,
            prompt: promptText,
          },
          signal,
        );
        const payload = {
          ok: decision.approved,
          response: decision.userResponse ?? decision.reason ?? '',
        };
        return {
          receipt: {
            id: toolCallId,
            turn,
            tool,
            tabId: targetTabId,
            ok: true,
            summary: decision.approved
              ? 'User answered prompt.'
              : 'User dismissed prompt.',
            data: payload,
            timestamp: Date.now(),
          },
          framedContent: promptFramer.frameUntrusted(
            'tool_receipt',
            JSON.stringify(redactReceipt(payload)),
          ),
        };
      }

      if (tool === 'manage_tabs') {
        const action = args.action as ManageTabsParams['action'];
        if (action === 'list') {
          const tabsList: DriverTabInfo[] = [];
          for (const id of run.attachedTabs) {
            try {
              const t = await this.tabs.get(id);
              tabsList.push({
                tabId: t.id ?? id,
                windowId: t.windowId ?? -1,
                url: redactUrl(t.url ?? ''),
                title: redactText(t.title ?? ''),
                active: Boolean(t.active),
                incognito: Boolean(t.incognito),
              });
            } catch {
              run.attachedTabs.delete(id);
            }
          }
          const result: ManageTabsResult = { tabs: tabsList };
          return {
            receipt: {
              id: toolCallId,
              turn,
              tool,
              ok: true,
              summary: `Listed ${tabsList.length} attached tab(s).`,
              data: result,
              timestamp: Date.now(),
            },
            framedContent: promptFramer.frameUntrusted(
              'tool_receipt',
              JSON.stringify(redactReceipt(result)),
            ),
          };
        }

        if (action === 'create') {
          const url = typeof args.url === 'string' ? args.url : undefined;
          if (url) {
            const decision = evaluateDomainPolicy(url, domainPolicy);
            if (!decision.allowed) {
              return makeErrorOutcome(
                decision.reason ?? 'DOMAIN_BLOCKED',
                decision.detail ?? 'Target URL blocked by domain policy.',
              );
            }
            const currentTabUrl = await this.resolveActiveTabUrl(
              run,
              activeTabId,
            );
            const effectivePageUrl = currentTabUrl || run.lastKnownUrl;
            let classification = classifyAction(
              { pageUrl: effectivePageUrl, targetUrl: url },
              {
                action: 'manage_tabs',
                pageUrl: effectivePageUrl,
                targetUrl: url,
              },
            );
            if (
              classification.level === 'allow' &&
              url !== 'about:blank' &&
              (!effectivePageUrl || !/^https?:\/\//i.test(effectivePageUrl))
            ) {
              classification = {
                level: 'confirm',
                reasons: ['CROSS_ORIGIN_NAVIGATION'],
                summary: `User confirmation required: open new tab at ${redactUrl(url)} without an active origin`,
                snapshot: classification.snapshot,
              };
            }
            const gate = await handleNavigationHitl(
              classification,
              url,
              `Open new tab at ${redactUrl(url)}`,
              'User rejected tab creation.',
            );
            if (!gate.proceed) {
              return gate.outcome;
            }
          }

          const res = await driver.manageTabs({
            action: 'create',
            url,
            active: typeof args.active === 'boolean' ? args.active : true,
          });
          if (res.tab && res.tab.tabId >= 0) {
            if (res.tab.incognito) {
              run.hasIncognitoTab = true;
            }
            run.attachedTabs.add(res.tab.tabId);
            params.onUpdateActiveTab(res.tab.tabId);
            await this.syncDnrTrackedTabs(run);
          }
          return {
            receipt: {
              id: toolCallId,
              turn,
              tool,
              tabId: res.tab?.tabId,
              ok: true,
              summary: `Created tab ${res.tab?.tabId ?? -1}.`,
              data: res,
              timestamp: Date.now(),
            },
            framedContent: promptFramer.frameUntrusted(
              'tool_receipt',
              JSON.stringify(redactReceipt(res)),
            ),
          };
        }

        const requestedTabId = args.tabId as number;
        if (!run.attachedTabs.has(requestedTabId)) {
          return makeErrorOutcome(
            'TAB_NOT_ATTACHED',
            `Tab ${requestedTabId} is not in the explicitly attached session tab set.`,
          );
        }

        const res = await driver.manageTabs({
          action,
          tabId: requestedTabId,
        });
        if (action === 'activate') {
          params.onUpdateActiveTab(requestedTabId);
        } else if (action === 'close') {
          run.attachedTabs.delete(requestedTabId);
          run.lastSnapshots.delete(requestedTabId);
          await this.syncDnrTrackedTabs(run);
        }
        return {
          receipt: {
            id: toolCallId,
            turn,
            tool,
            tabId: requestedTabId,
            ok: true,
            summary: `Executed manage_tabs.${action} on tab ${requestedTabId}.`,
            data: res,
            timestamp: Date.now(),
          },
          framedContent: promptFramer.frameUntrusted(
            'tool_receipt',
            JSON.stringify(redactReceipt(res)),
          ),
        };
      }

      if (!run.attachedTabs.has(targetTabId)) {
        return makeErrorOutcome(
          'TAB_NOT_ATTACHED',
          `Tab ${targetTabId} is not attached to this agent session.`,
        );
      }

      const tab = await this.tabs.get(targetTabId);
      if (tab.incognito === true) {
        run.hasIncognitoTab = true;
      }

      const currentUrl = tab.url ?? '';
      if (tool !== 'navigate' && currentUrl && currentUrl !== 'about:blank') {
        const policyDecision = evaluateDomainPolicy(currentUrl, domainPolicy);
        if (!policyDecision.allowed) {
          return makeErrorOutcome(
            policyDecision.reason ?? 'DOMAIN_BLOCKED',
            policyDecision.detail ??
              `Current tab URL is blocked by domain policy: ${redactUrl(currentUrl)}`,
          );
        }
      }

      if (tool === 'read_page') {
        const snapshot = await driver.readPage(targetTabId, {
          maxElements:
            typeof args.maxElements === 'number' ? args.maxElements : undefined,
          includeHidden:
            typeof args.includeHidden === 'boolean'
              ? args.includeHidden
              : undefined,
        });
        run.lastSnapshots.set(targetTabId, snapshot);
        if (snapshot.url && /^https?:\/\//i.test(snapshot.url)) {
          run.lastKnownUrl = snapshot.url;
        }

        const redactedPayload = toRedactedSnapshotPayload(snapshot);
        const dialogMessages = snapshot.dialogEvents.map(
          (d) =>
            `${d.kind}: ${scrubDialogMessage(d.message)} (returned ${String(d.returnValue)})`,
        );

        const framedContent = promptFramer.framePageContext({
          url: snapshot.url,
          title: snapshot.title,
          dialogMessages,
          snapshot: JSON.stringify(redactedPayload),
        });

        return {
          receipt: {
            id: toolCallId,
            turn,
            tool,
            tabId: targetTabId,
            ok: true,
            summary: `Read ${snapshot.elements.length} elements from ${redactUrl(snapshot.url)}.`,
            data: {
              url: redactedPayload.url,
              elementCount: snapshot.elements.length,
              skippedFrames: snapshot.skippedFrames.length,
            },
            timestamp: Date.now(),
          },
          framedContent,
        };
      }

      if (tool === 'capture_view') {
        const shot = await driver.captureView(targetTabId, {
          maxDimension:
            typeof args.maxDimension === 'number'
              ? args.maxDimension
              : undefined,
          format:
            args.format === 'jpeg' || args.format === 'png'
              ? args.format
              : undefined,
          quality: typeof args.quality === 'number' ? args.quality : undefined,
        });
        const metaSummary = {
          width: shot.width,
          height: shot.height,
          originalWidth: shot.originalWidth,
          originalHeight: shot.originalHeight,
          scale: shot.scale,
          inverseScale: shot.inverseScale,
          maskedRectCount: shot.maskedRectCount,
        };
        return {
          receipt: {
            id: toolCallId,
            turn,
            tool,
            tabId: targetTabId,
            ok: true,
            summary: `Captured ${shot.width}x${shot.height} view (${shot.maskedRectCount} sensitive regions masked).`,
            data: metaSummary,
            timestamp: Date.now(),
          },
          framedContent: promptFramer.frameUntrusted(
            'tool_receipt',
            JSON.stringify(metaSummary),
          ),
          screenshot: shot,
        };
      }

      if (tool === 'scroll') {
        const ref = typeof args.ref === 'string' ? args.ref : undefined;
        const receipt = await driver.actuate(targetTabId, {
          kind: 'scroll',
          ref,
          direction:
            args.direction === 'up' ||
            args.direction === 'down' ||
            args.direction === 'left' ||
            args.direction === 'right'
              ? args.direction
              : undefined,
          amount: typeof args.amount === 'number' ? args.amount : undefined,
          deltaX: typeof args.deltaX === 'number' ? args.deltaX : undefined,
          deltaY: typeof args.deltaY === 'number' ? args.deltaY : undefined,
        });
        const cleanReceipt = redactReceipt(receipt);
        return {
          receipt: {
            id: toolCallId,
            turn,
            tool,
            tabId: targetTabId,
            ok: !cleanReceipt.errorCode,
            summary:
              cleanReceipt.errorMessage ?? `Scrolled ${cleanReceipt.ref}.`,
            data: cleanReceipt,
            ...(cleanReceipt.errorCode
              ? { errorCode: cleanReceipt.errorCode }
              : {}),
            timestamp: Date.now(),
          },
          framedContent: promptFramer.frameUntrusted(
            'tool_receipt',
            JSON.stringify(cleanReceipt),
          ),
        };
      }

      if (tool === 'navigate') {
        const destUrl = String(args.url);
        const decision = evaluateDomainPolicy(destUrl, domainPolicy);
        if (!decision.allowed) {
          return makeErrorOutcome(
            decision.reason ?? 'DOMAIN_BLOCKED',
            decision.detail ?? `Navigation to "${redactUrl(destUrl)}" blocked.`,
          );
        }

        const requestCtx = buildActionRequestContext(
          'navigate',
          args,
          currentUrl,
        );
        const classification = classifyAction(
          { pageUrl: currentUrl, targetUrl: destUrl },
          requestCtx,
        );
        const gate = await handleNavigationHitl(
          classification,
          destUrl,
          `Navigate to cross-origin URL ${redactUrl(destUrl)}`,
          'User rejected navigation.',
        );
        if (!gate.proceed) {
          return gate.outcome;
        }

        const navRes = await driver.navigate({
          tabId: targetTabId,
          url: destUrl,
          waitUntil:
            args.waitUntil === 'domcontentloaded'
              ? 'domcontentloaded'
              : 'complete',
        });
        run.lastSnapshots.delete(targetTabId);
        if (navRes.url && navRes.url !== 'about:blank') {
          const postNavDecision = evaluateDomainPolicy(
            navRes.url,
            domainPolicy,
          );
          if (!postNavDecision.allowed) {
            return makeErrorOutcome(
              postNavDecision.reason ?? 'DOMAIN_BLOCKED',
              postNavDecision.detail ??
                `Post-navigation URL "${redactUrl(navRes.url)}" is blocked by domain policy.`,
            );
          }
          if (/^https?:\/\//i.test(navRes.url)) {
            run.lastKnownUrl = navRes.url;
          }
        }
        const safeNav = {
          url: redactUrl(navRes.url),
          title: redactText(navRes.title),
        };
        return {
          receipt: {
            id: toolCallId,
            turn,
            tool,
            tabId: targetTabId,
            ok: true,
            summary: `Navigated to ${safeNav.url}.`,
            data: safeNav,
            timestamp: Date.now(),
          },
          framedContent: promptFramer.framePageContext({
            url: navRes.url,
            title: navRes.title,
            toolReceipt: JSON.stringify(safeNav),
          }),
        };
      }

      // Mutating DOM actions: click, type_text, select_option, press_key, upload_file
      const ref = typeof args.ref === 'string' ? args.ref : undefined;
      let baselineSnapshot = run.lastSnapshots.get(targetTabId);

      if (
        !baselineSnapshot ||
        (ref && !baselineSnapshot.elements.some((e) => e.ref === ref))
      ) {
        baselineSnapshot = await driver.readPage(targetTabId);
        run.lastSnapshots.set(targetTabId, baselineSnapshot);
      }

      if (ref && !baselineSnapshot.elements.some((e) => e.ref === ref)) {
        return makeErrorOutcome(
          'REF_NOT_FOUND',
          `Element ref "${ref}" was not found in the current DOM snapshot.`,
        );
      }

      const requestCtx = buildActionRequestContext(
        tool,
        args,
        baselineSnapshot.url || currentUrl,
      );
      const initialMeta = buildLiveTargetMetadata(
        baselineSnapshot,
        ref,
        tool,
        args,
        baselineSnapshot.url || currentUrl,
      );
      const classification: ActionClassification = classifyAction(
        initialMeta,
        requestCtx,
      );

      if (classification.level === 'takeover') {
        await params.onPauseStatus('awaiting_takeover');
        const hitl = await this.requestHitl(
          {
            id: createId('hitl'),
            sessionId: run.sessionId,
            kind: 'takeover',
            tool,
            tabId: targetTabId,
            reasons: classification.reasons,
            summary: classification.summary,
            target: classification.snapshot,
          },
          signal,
        );
        if (!hitl.approved) {
          return makeErrorOutcome(
            'USER_REJECTED',
            hitl.reason ?? 'User cancelled sensitive human takeover.',
            { countSkipError: true },
          );
        }
        run.lastSnapshots.delete(targetTabId);
        const takeoverResult = {
          ok: true,
          takeoverCompleted: true,
          reasons: classification.reasons,
          note: 'Human takeover completed. Call read_page before continuing.',
        };
        return {
          receipt: {
            id: toolCallId,
            turn,
            tool,
            tabId: targetTabId,
            ok: true,
            summary: `Human takeover completed (${classification.reasons.join(', ')}).`,
            data: takeoverResult,
            timestamp: Date.now(),
          },
          framedContent: promptFramer.frameUntrusted(
            'tool_receipt',
            JSON.stringify(takeoverResult),
          ),
        };
      }

      if (classification.level === 'confirm') {
        await params.onPauseStatus('awaiting_confirmation');
        const hitl = await this.requestHitl(
          {
            id: createId('hitl'),
            sessionId: run.sessionId,
            kind: 'confirm',
            tool,
            tabId: targetTabId,
            reasons: classification.reasons,
            summary: classification.summary,
            target: classification.snapshot,
          },
          signal,
        );
        if (!hitl.approved) {
          return makeErrorOutcome(
            'USER_REJECTED',
            hitl.reason ?? 'User rejected action confirmation.',
            { countSkipError: true },
          );
        }
      }

      // INV-005: Always re-read live DOM metadata and run TOCTOU verification
      // immediately prior to ANY mutating DOM dispatch (including allow-level).
      const liveSnapshot = await driver.readPage(targetTabId);
      run.lastSnapshots.set(targetTabId, liveSnapshot);

      const liveTargetMissing =
        ref !== undefined && !liveSnapshot.elements.some((e) => e.ref === ref);

      const liveMeta = liveTargetMissing
        ? null
        : buildLiveTargetMetadata(
            liveSnapshot,
            ref,
            tool,
            args,
            liveSnapshot.url || currentUrl,
          );

      const toctou = verifyActionTarget(
        classification.snapshot,
        liveMeta,
        requestCtx,
      );
      if (!toctou.ok) {
        this.emit({
          type: 'toctou_abort',
          sessionId: run.sessionId,
          tool,
          ref: ref ?? 'document',
          reason: toctou.reason,
          changes: toctou.changes,
        });
        return makeErrorOutcome('TARGET_CHANGED', toctou.reason, {
          abortReason: 'TARGET_CHANGED',
        });
      }

      const command = buildActuatorCommand(tool, args);
      const rawReceipt = await driver.actuate(targetTabId, command);
      run.lastSnapshots.delete(targetTabId);
      if (rawReceipt.dialogEvents && rawReceipt.dialogEvents.length > 0) {
        rawReceipt.dialogEvents = rawReceipt.dialogEvents.map((ev) => ({
          ...ev,
          message: scrubDialogMessage(ev.message),
        }));
      }
      const cleanReceipt = redactReceipt(rawReceipt);

      const ok = cleanReceipt.dispatched && !cleanReceipt.errorCode;
      const receiptRef = cleanReceipt.ref || ref;
      const noEffectRef =
        ok && cleanReceipt.effect === 'none' && receiptRef !== 'document'
          ? receiptRef
          : undefined;
      const changedRef =
        ok && cleanReceipt.effect === 'changed' && receiptRef !== 'document'
          ? receiptRef
          : undefined;

      const summary = cleanReceipt.errorMessage
        ? cleanReceipt.errorMessage
        : `${tool}(${cleanReceipt.ref}) -> effect=${cleanReceipt.effect}, postcondition=${cleanReceipt.postcondition}`;

      return {
        receipt: {
          id: toolCallId,
          turn,
          tool,
          tabId: targetTabId,
          ok,
          summary: redactText(summary),
          data: cleanReceipt,
          ...(cleanReceipt.errorCode
            ? { errorCode: cleanReceipt.errorCode }
            : {}),
          timestamp: Date.now(),
        },
        framedContent: promptFramer.frameUntrusted(
          'tool_receipt',
          JSON.stringify(cleanReceipt),
        ),
        noEffectRef,
        changedRef,
      };
    } catch (err) {
      if (signal.aborted) {
        return makeErrorOutcome('ABORTED', 'Aborted by user.', {
          abortReason: 'USER_ABORTED',
        });
      }
      const msg = err instanceof Error ? err.message : String(err);
      const code =
        (err as { rpcCode?: string; code?: string }).rpcCode ??
        (err as { code?: string }).code ??
        'EXECUTION_ERROR';
      return makeErrorOutcome(code, msg);
    }
  }
}

function buildActuatorCommand(
  tool: CompiledToolName,
  args: Record<string, unknown>,
): ActuatorCommand {
  switch (tool) {
    case 'click':
      return {
        kind: 'click',
        ref: String(args.ref),
        button:
          args.button === 'left' ||
          args.button === 'right' ||
          args.button === 'middle'
            ? args.button
            : undefined,
        clickCount:
          args.clickCount === 1 || args.clickCount === 2
            ? args.clickCount
            : undefined,
      };
    case 'type_text':
      return {
        kind: 'type_text',
        ref: String(args.ref),
        text: String(args.text),
        clear: typeof args.clear === 'boolean' ? args.clear : undefined,
        pressEnter:
          typeof args.pressEnter === 'boolean' ? args.pressEnter : undefined,
      };
    case 'select_option':
      return {
        kind: 'select_option',
        ref: String(args.ref),
        value: typeof args.value === 'string' ? args.value : undefined,
        label: typeof args.label === 'string' ? args.label : undefined,
        values: Array.isArray(args.values)
          ? (args.values as string[])
          : undefined,
      };
    case 'press_key': {
      const mods =
        args.modifiers && typeof args.modifiers === 'object'
          ? (args.modifiers as Record<string, unknown>)
          : undefined;
      return {
        kind: 'press_key',
        key: String(args.key),
        ref: typeof args.ref === 'string' ? args.ref : undefined,
        code: typeof args.code === 'string' ? args.code : undefined,
        modifiers: mods
          ? {
              ctrl: Boolean(mods.ctrl),
              alt: Boolean(mods.alt),
              shift: Boolean(mods.shift),
              meta: Boolean(mods.meta),
            }
          : undefined,
      };
    }
    case 'upload_file':
      return {
        kind: 'upload_file',
        ref: String(args.ref),
        files: args.files as Extract<
          ActuatorCommand,
          { kind: 'upload_file' }
        >['files'],
      };
    default:
      throw new Error(`Unsupported actuator tool: ${tool}`);
  }
}
