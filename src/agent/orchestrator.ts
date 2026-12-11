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
  isMutatingToolName,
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
  readonly containerName?: string;
  readonly color?: string;
  readonly icon?: string;
  readonly active?: boolean;
  readonly requireContainer?: boolean;
}

export interface ContainerTabResult {
  readonly tabId: number;
  readonly isolated: boolean;
  readonly cookieStoreId?: string;
  readonly incognito: boolean;
}

export interface RunParams {
  readonly sessionId?: string;
  readonly goal: string;
  readonly tabId: number;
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

export interface ResumeParams {
  readonly sessionId: string;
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
  readonly enableDnr?: boolean;
  readonly syncSessionMode?: (
    sessionId: string,
    mode: AgentMode,
  ) => Promise<void>;
  readonly onHitlRequest?: (
    request: HitlRequest,
  ) => Promise<HitlDecision> | HitlDecision;
  readonly onEvent?: (event: OrchestratorEvent) => void;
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
  const random =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${random}`;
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
  return {
    action: tool,
    pageUrl,
    targetUrl: typeof args.url === 'string' ? args.url : undefined,
    key: typeof args.key === 'string' ? args.key : undefined,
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

export class AgentOrchestrator {
  private readonly customDriver?: BrowserDriver;
  private readonly vaultStore: VaultStore;
  private readonly sessionStore: AgentSessionStore;
  private readonly llmClient: LlmClient;
  private readonly tabs: TabsApiLike;
  private readonly contextualIdentities: ContextualIdentitiesApiLike | null;
  private readonly dnrAdapter?: DnrApiAdapter;
  private readonly webNavigationOnCommitted?: WebNavigationCommittedEvent;
  private readonly enableDnr: boolean;
  private readonly syncSessionMode?: (
    sessionId: string,
    mode: AgentMode,
  ) => Promise<void>;
  private readonly onHitlRequest?: OrchestratorDependencies['onHitlRequest'];
  private readonly eventListeners = new Set<(e: OrchestratorEvent) => void>();

  private activeAbortController: AbortController | null = null;
  private activeDnrManager: DnrPolicyManager | null = null;
  private activeDomainPolicy: DomainPolicyConfig = {};
  private readonly attachedTabs = new Set<number>();
  private readonly lastSnapshots = new Map<number, PageSnapshot>();
  private readonly pendingHitl = new Map<string, PendingHitlEntry>();
  private hasIncognitoTab = false;
  private activeSessionId: string | null = null;
  private activeMode: AgentMode = 'read';
  private activeDriver: BrowserDriver | null = null;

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
    this.enableDnr = deps.enableDnr ?? true;
    this.syncSessionMode = deps.syncSessionMode;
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
    return new Set(this.attachedTabs);
  }

  isIncognitoSession(): boolean {
    return this.hasIncognitoTab;
  }

  getPendingHitlRequests(): HitlRequest[] {
    return Array.from(this.pendingHitl.values()).map((entry) => entry.request);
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
    if (
      this.activeAbortController &&
      !this.activeAbortController.signal.aborted
    ) {
      this.activeAbortController.abort(new Error(reason));
    }
    for (const [reqId, entry] of this.pendingHitl.entries()) {
      this.pendingHitl.delete(reqId);
      entry.reject(new Error(reason));
    }
  }

  async setMode(mode: AgentMode): Promise<void> {
    this.activeMode = mode;
    if (this.activeSessionId) {
      if (this.syncSessionMode) {
        await this.syncSessionMode(this.activeSessionId, mode);
      } else if (
        this.activeDriver &&
        'setSessionMode' in this.activeDriver &&
        typeof (
          this.activeDriver as {
            setSessionMode?: (m: AgentMode) => Promise<void>;
          }
        ).setSessionMode === 'function'
      ) {
        await (
          this.activeDriver as {
            setSessionMode: (m: AgentMode) => Promise<void>;
          }
        ).setSessionMode(mode);
      }
    }
  }

  async attachTab(
    tabId: number,
    policy: DomainPolicyConfig = this.activeDomainPolicy,
  ): Promise<Browser.tabs.Tab> {
    const tab = await this.tabs.get(tabId);
    if (tab.incognito === true) {
      this.hasIncognitoTab = true;
    }
    if (tab.url && tab.url !== 'about:blank') {
      const decision = evaluateDomainPolicy(tab.url, policy);
      if (!decision.allowed) {
        throw new AgentDomainBlockedError(decision);
      }
    }
    this.attachedTabs.add(tabId);
    if (this.activeDriver) {
      await this.activeDriver.attachTab(tabId);
    }
    if (this.activeDnrManager?.isActive()) {
      await this.activeDnrManager.setTrackedTabIds([...this.attachedTabs]);
    }
    return tab;
  }

  async detachTab(tabId: number): Promise<void> {
    this.attachedTabs.delete(tabId);
    this.lastSnapshots.delete(tabId);
    if (this.activeDriver) {
      await this.activeDriver.detachTab(tabId).catch(() => {});
    }
    if (this.activeDnrManager?.isActive()) {
      await this.activeDnrManager.setTrackedTabIds([...this.attachedTabs]);
    }
  }

  /**
   * Optional Firefox contextualIdentities helper: creates or reuses an isolated
   * container tab when available and attaches it to the explicit tab set.
   */
  async createIsolatedContainerTab(
    options: ContainerTabOptions = {},
  ): Promise<ContainerTabResult> {
    if (options.url && options.url !== 'about:blank') {
      const decision = evaluateDomainPolicy(
        options.url,
        this.activeDomainPolicy,
      );
      if (!decision.allowed) {
        throw new AgentDomainBlockedError(decision);
      }
    }

    const ci = this.contextualIdentities;
    if (
      ci &&
      typeof ci.query === 'function' &&
      typeof ci.create === 'function'
    ) {
      const containerName = options.containerName ?? 'BYOK Agent';
      const existing = await ci.query({ name: containerName });
      const identity =
        existing[0] ??
        (await ci.create({
          name: containerName,
          color: options.color ?? 'blue',
          icon: options.icon ?? 'circle',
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
      await this.attachTab(tabId);
      return {
        tabId,
        isolated: true,
        cookieStoreId: identity.cookieStoreId,
        incognito: Boolean(created.incognito),
      };
    }

    if (options.requireContainer) {
      throw new Error(
        'Firefox contextualIdentities API is unavailable in this browser or lacks permission.',
      );
    }

    const created = await this.tabs.create({
      url: options.url,
      active: options.active ?? true,
    });
    const tabId = created.id ?? -1;
    if (tabId < 0) {
      throw new Error('Failed to create browser tab.');
    }
    await this.attachTab(tabId);
    return {
      tabId,
      isolated: false,
      incognito: Boolean(created.incognito),
    };
  }

  private getOrCreateDriver(sessionId: string): BrowserDriver {
    if (this.customDriver) {
      return this.customDriver;
    }
    return createRpcBrowserDriver(sessionId, () => this.activeMode);
  }

  private async syncModeWithDriver(
    sessionId: string,
    mode: AgentMode,
    driver: BrowserDriver,
  ): Promise<void> {
    if (this.syncSessionMode) {
      await this.syncSessionMode(sessionId, mode);
    } else if (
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
    const sessionId = params.sessionId ?? createId('sess');
    const mode: AgentMode = params.mode ?? 'read';
    const domainPolicy = params.domainPolicy ?? {};
    const promptFramer = new PromptFramer();
    const systemInstructions =
      params.systemInstructions ?? DEFAULT_SYSTEM_INSTRUCTIONS;
    const systemPrompt = `${systemInstructions.trim()}\n\n${promptFramer.buildSystemGuardrail()}`;
    const userPrompt = `USER GOAL (IMMUTABLE):\n${params.goal.trim()}`;

    this.attachedTabs.clear();
    this.lastSnapshots.clear();
    this.hasIncognitoTab = false;
    this.activeSessionId = sessionId;
    this.activeMode = mode;
    this.activeDomainPolicy = domainPolicy;
    const driver = this.getOrCreateDriver(sessionId);
    this.activeDriver = driver;

    const target = await resolveLlmTargetFromVault(
      {
        providerId: params.providerId,
        model: params.model,
        customBaseUrl: params.customBaseUrl,
        target: params.target,
      },
      this.vaultStore,
    );

    await this.syncModeWithDriver(sessionId, mode, driver);
    await this.attachTab(params.tabId, domainPolicy);

    const now = Date.now();
    const messages: LlmMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ];
    const messageTurns: number[] = [0, 0];

    return this.executeLoop({
      sessionId,
      goal: params.goal,
      mode,
      activeTabId: params.tabId,
      resumed: false,
      target,
      driver,
      promptFramer,
      domainPolicy,
      messages,
      messageTurns,
      receipts: [],
      initialTurnCount: 0,
      initialConsecutiveErrors: 0,
      initialNoEffectByRef: new Map(),
      createdAt: now,
      maxTurns: params.maxTurns ?? DEFAULT_MAX_TURNS,
      maxConsecutiveErrors:
        params.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_ERRORS,
      maxNoEffectRetries:
        params.maxNoEffectRetries ?? DEFAULT_MAX_NO_EFFECT_RETRIES,
      mockScript: params.mockScript,
      temperature: params.temperature,
      maxTokens: params.maxTokens,
    });
  }

  async resume(params: ResumeParams): Promise<RunResult> {
    const checkpoint = await this.sessionStore.loadCheckpoint(params.sessionId);
    if (!checkpoint) {
      throw new Error(`No checkpoint found for session "${params.sessionId}".`);
    }

    const mode: AgentMode = params.mode ?? checkpoint.mode;
    const domainPolicy = params.domainPolicy ?? {};
    const promptFramer = new PromptFramer(checkpoint.promptNonce);

    this.attachedTabs.clear();
    this.lastSnapshots.clear();
    this.hasIncognitoTab = checkpoint.hasIncognitoTab;
    this.activeSessionId = checkpoint.sessionId;
    this.activeMode = mode;
    this.activeDomainPolicy = domainPolicy;
    const driver = this.getOrCreateDriver(checkpoint.sessionId);
    this.activeDriver = driver;

    const target = await resolveLlmTargetFromVault(
      {
        providerId: params.providerId,
        model: params.model,
        customBaseUrl: params.customBaseUrl,
        target: params.target,
      },
      this.vaultStore,
    );

    await this.syncModeWithDriver(checkpoint.sessionId, mode, driver);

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
      this.attachedTabs.has(checkpoint.activeTabId)
        ? checkpoint.activeTabId
        : Array.from(this.attachedTabs)[0];

    if (activeTabId === undefined) {
      throw new Error(
        `Cannot resume session "${checkpoint.sessionId}": no attached tabs remain open.`,
      );
    }

    const messages = [...checkpoint.messages];
    if (params.systemInstructions && messages[0]?.role === 'system') {
      messages[0] = {
        role: 'system',
        content: `${params.systemInstructions.trim()}\n\n${promptFramer.buildSystemGuardrail()}`,
      };
    }

    const messageTurns =
      checkpoint.messageTurns.length === messages.length
        ? [...checkpoint.messageTurns]
        : messages.map(() => 0);

    return this.executeLoop({
      sessionId: checkpoint.sessionId,
      goal: checkpoint.goal,
      mode,
      activeTabId,
      resumed: true,
      target,
      driver,
      promptFramer,
      domainPolicy,
      messages,
      messageTurns,
      receipts: [...checkpoint.receipts],
      initialTurnCount: checkpoint.turnCount,
      initialConsecutiveErrors: checkpoint.consecutiveErrors,
      initialNoEffectByRef: new Map(Object.entries(checkpoint.noEffectByRef)),
      createdAt: checkpoint.createdAt,
      maxTurns: params.maxTurns ?? DEFAULT_MAX_TURNS,
      maxConsecutiveErrors:
        params.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_ERRORS,
      maxNoEffectRetries:
        params.maxNoEffectRetries ?? DEFAULT_MAX_NO_EFFECT_RETRIES,
      mockScript: params.mockScript,
      temperature: params.temperature,
      maxTokens: params.maxTokens,
    });
  }

  private async executeLoop(ctx: {
    sessionId: string;
    goal: string;
    mode: AgentMode;
    activeTabId: number;
    resumed: boolean;
    target: LlmProviderTarget;
    driver: BrowserDriver;
    promptFramer: PromptFramer;
    domainPolicy: DomainPolicyConfig;
    messages: LlmMessage[];
    messageTurns: number[];
    receipts: CheckpointToolReceipt[];
    initialTurnCount: number;
    initialConsecutiveErrors: number;
    initialNoEffectByRef: Map<string, number>;
    createdAt: number;
    maxTurns: number;
    maxConsecutiveErrors: number;
    maxNoEffectRetries: number;
    mockScript?: MockScript;
    temperature?: number;
    maxTokens?: number;
  }): Promise<RunResult> {
    const abortController = new AbortController();
    this.activeAbortController = abortController;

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
        sessionId: ctx.sessionId,
        goal: ctx.goal,
        mode: this.activeMode,
        status,
        attachedTabIds: Array.from(this.attachedTabs),
        activeTabId,
        hasIncognitoTab: this.hasIncognitoTab,
        turnCount,
        consecutiveErrors,
        noEffectByRef: noEffectRecord,
        messages,
        messageTurns,
        receipts,
        promptNonce: ctx.promptFramer.nonce,
        ...(stopReason ? { stopReason } : {}),
        createdAt: ctx.createdAt,
        updatedAt: Date.now(),
      };
      const result = await this.sessionStore.saveCheckpoint(checkpoint);
      this.emit({
        type: 'checkpoint_saved',
        sessionId: ctx.sessionId,
        turn: turnForEvent,
        result,
      });
    };

    const dnrManager =
      this.enableDnr && this.attachedTabs.size > 0
        ? new DnrPolicyManager(ctx.domainPolicy, {
            tabIds: Array.from(this.attachedTabs),
            dnr: this.dnrAdapter,
            webNavigationOnCommitted: this.webNavigationOnCommitted,
            tabs: this.tabs as unknown as TabsRedirectAdapter,
            onBlockedNavigation: (event) => {
              this.emit({
                type: 'blocked_navigation',
                sessionId: ctx.sessionId,
                event,
              });
            },
          })
        : null;
    this.activeDnrManager = dnrManager;

    const tabRemovedListener = (removedTabId: number) => {
      if (this.attachedTabs.has(removedTabId)) {
        this.attachedTabs.delete(removedTabId);
        this.lastSnapshots.delete(removedTabId);
      }
    };
    this.tabs.onRemoved?.addListener(tabRemovedListener);

    try {
      if (dnrManager) {
        await dnrManager.activate();
      }

      this.emit({
        type: 'run_started',
        sessionId: ctx.sessionId,
        goal: ctx.goal,
        mode: this.activeMode,
        resumed: ctx.resumed,
        attachedTabIds: Array.from(this.attachedTabs),
        hasIncognitoTab: this.hasIncognitoTab,
      });

      while (true) {
        if (abortController.signal.aborted) {
          await saveCheckpoint('aborted', turnCount, 'USER_ABORTED');
          this.emit({
            type: 'run_aborted',
            sessionId: ctx.sessionId,
            stopReason: 'USER_ABORTED',
            detail: 'Run aborted by user.',
          });
          return {
            sessionId: ctx.sessionId,
            status: 'aborted',
            stopReason: 'USER_ABORTED',
            finalText,
            turnCount,
            receipts,
            attachedTabIds: Array.from(this.attachedTabs),
            hasIncognitoTab: this.hasIncognitoTab,
          };
        }

        if (turnCount >= ctx.maxTurns) {
          const detail = `Circuit breaker triggered: reached max turns (${ctx.maxTurns}).`;
          this.emit({
            type: 'circuit_breaker',
            sessionId: ctx.sessionId,
            reason: 'MAX_TURNS_EXCEEDED',
            detail,
          });
          await saveCheckpoint('aborted', turnCount, 'MAX_TURNS_EXCEEDED');
          this.emit({
            type: 'run_aborted',
            sessionId: ctx.sessionId,
            stopReason: 'MAX_TURNS_EXCEEDED',
            detail,
          });
          return {
            sessionId: ctx.sessionId,
            status: 'aborted',
            stopReason: 'MAX_TURNS_EXCEEDED',
            finalText,
            turnCount,
            receipts,
            attachedTabIds: Array.from(this.attachedTabs),
            hasIncognitoTab: this.hasIncognitoTab,
          };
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
          tools: getToolsForMode(this.activeMode),
          temperature: ctx.temperature,
          maxTokens: ctx.maxTokens,
          signal: abortController.signal,
          ...(ctx.mockScript ? { mockScript: ctx.mockScript } : {}),
        };

        let response: LlmResponse | undefined;
        try {
          for await (const event of this.llmClient.stream(request)) {
            switch (event.type) {
              case 'text_delta':
                this.emit({
                  type: 'text_delta',
                  sessionId: ctx.sessionId,
                  turn: nextTurn,
                  text: event.text,
                });
                break;
              case 'reasoning_delta':
                this.emit({
                  type: 'reasoning_delta',
                  sessionId: ctx.sessionId,
                  turn: nextTurn,
                  text: event.text,
                });
                break;
              case 'tool_call_start':
                this.emit({
                  type: 'tool_call_start',
                  sessionId: ctx.sessionId,
                  turn: nextTurn,
                  id: event.id,
                  name: event.name,
                });
                break;
              case 'tool_call_delta':
                this.emit({
                  type: 'tool_call_delta',
                  sessionId: ctx.sessionId,
                  turn: nextTurn,
                  id: event.id,
                  argumentsDelta: event.argumentsDelta,
                });
                break;
              case 'tool_call_done':
                this.emit({
                  type: 'tool_call_done',
                  sessionId: ctx.sessionId,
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
            abortController.signal.aborted ||
            (err instanceof LlmError && err.code === 'ABORTED')
          ) {
            await saveCheckpoint('aborted', turnCount, 'USER_ABORTED');
            this.emit({
              type: 'run_aborted',
              sessionId: ctx.sessionId,
              stopReason: 'USER_ABORTED',
              detail: 'Stream aborted by user.',
            });
            return {
              sessionId: ctx.sessionId,
              status: 'aborted',
              stopReason: 'USER_ABORTED',
              finalText,
              turnCount,
              receipts,
              attachedTabIds: Array.from(this.attachedTabs),
              hasIncognitoTab: this.hasIncognitoTab,
            };
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          await saveCheckpoint('error', turnCount, 'LLM_ERROR');
          this.emit({
            type: 'run_error',
            sessionId: ctx.sessionId,
            error: errMsg,
          });
          return {
            sessionId: ctx.sessionId,
            status: 'error',
            stopReason: 'LLM_ERROR',
            finalText,
            turnCount,
            receipts,
            attachedTabIds: Array.from(this.attachedTabs),
            hasIncognitoTab: this.hasIncognitoTab,
            error: errMsg,
          };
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
            sessionId: ctx.sessionId,
            turn: turnCount,
            finishReason: response.finishReason,
          });
          await saveCheckpoint('completed', turnCount, 'COMPLETED');
          this.emit({
            type: 'run_completed',
            sessionId: ctx.sessionId,
            turnCount,
            finalText,
          });
          return {
            sessionId: ctx.sessionId,
            status: 'completed',
            stopReason: 'COMPLETED',
            finalText,
            turnCount,
            receipts,
            attachedTabIds: Array.from(this.attachedTabs),
            hasIncognitoTab: this.hasIncognitoTab,
          };
        }

        const pendingScreenshots: Array<{
          shot: ScreenshotResult;
          tabId: number;
        }> = [];

        for (const toolCall of response.toolCalls) {
          if (abortController.signal.aborted) {
            await saveCheckpoint('aborted', turnCount, 'USER_ABORTED');
            this.emit({
              type: 'run_aborted',
              sessionId: ctx.sessionId,
              stopReason: 'USER_ABORTED',
              detail: 'Aborted before tool dispatch.',
            });
            return {
              sessionId: ctx.sessionId,
              status: 'aborted',
              stopReason: 'USER_ABORTED',
              finalText,
              turnCount,
              receipts,
              attachedTabIds: Array.from(this.attachedTabs),
              hasIncognitoTab: this.hasIncognitoTab,
            };
          }

          const validation = parseAndValidateToolCall(
            toolCall.name,
            toolCall.argumentsJson,
            this.activeMode,
          );

          if (!validation.ok) {
            consecutiveErrors += 1;
            const errReceipt: CheckpointToolReceipt = {
              id: toolCall.id,
              turn: turnCount,
              tool:
                isMutatingToolName(toolCall.name as CompiledToolName) ||
                validation.code === 'READ_MODE_FORBIDDEN'
                  ? (toolCall.name as CompiledToolName)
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
              content: ctx.promptFramer.frameUntrusted(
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

            if (consecutiveErrors >= ctx.maxConsecutiveErrors) {
              const detail = `Circuit breaker triggered: ${consecutiveErrors} consecutive tool errors.`;
              this.emit({
                type: 'circuit_breaker',
                sessionId: ctx.sessionId,
                reason: 'CONSECUTIVE_ERRORS_EXCEEDED',
                detail,
              });
              await saveCheckpoint(
                'aborted',
                turnCount,
                'CONSECUTIVE_ERRORS_EXCEEDED',
              );
              this.emit({
                type: 'run_aborted',
                sessionId: ctx.sessionId,
                stopReason: 'CONSECUTIVE_ERRORS_EXCEEDED',
                detail,
              });
              return {
                sessionId: ctx.sessionId,
                status: 'aborted',
                stopReason: 'CONSECUTIVE_ERRORS_EXCEEDED',
                finalText,
                turnCount,
                receipts,
                attachedTabIds: Array.from(this.attachedTabs),
                hasIncognitoTab: this.hasIncognitoTab,
              };
            }
            continue;
          }

          const tool = validation.tool;
          const args = validation.args;
          const targetTabId = validation.tabId ?? activeTabId;

          this.emit({
            type: 'tool_execution_start',
            sessionId: ctx.sessionId,
            turn: turnCount,
            tool,
            toolCallId: toolCall.id,
            tabId: targetTabId,
          });

          const outcome = await this.executeValidatedTool({
            sessionId: ctx.sessionId,
            turn: turnCount,
            toolCallId: toolCall.id,
            tool,
            args,
            targetTabId,
            driver: ctx.driver,
            domainPolicy: ctx.domainPolicy,
            promptFramer: ctx.promptFramer,
            signal: abortController.signal,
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
            sessionId: ctx.sessionId,
            turn: turnCount,
            receipt: outcome.receipt,
          });

          if (outcome.abortReason === 'TARGET_CHANGED') {
            await saveCheckpoint('aborted', turnCount, 'TARGET_CHANGED');
            this.emit({
              type: 'run_aborted',
              sessionId: ctx.sessionId,
              stopReason: 'TARGET_CHANGED',
              detail: outcome.receipt.summary,
            });
            return {
              sessionId: ctx.sessionId,
              status: 'aborted',
              stopReason: 'TARGET_CHANGED',
              finalText,
              turnCount,
              receipts,
              attachedTabIds: Array.from(this.attachedTabs),
              hasIncognitoTab: this.hasIncognitoTab,
              error: outcome.receipt.summary,
            };
          }

          if (outcome.abortReason === 'USER_ABORTED') {
            await saveCheckpoint('aborted', turnCount, 'USER_ABORTED');
            this.emit({
              type: 'run_aborted',
              sessionId: ctx.sessionId,
              stopReason: 'USER_ABORTED',
              detail: 'Aborted during tool execution.',
            });
            return {
              sessionId: ctx.sessionId,
              status: 'aborted',
              stopReason: 'USER_ABORTED',
              finalText,
              turnCount,
              receipts,
              attachedTabIds: Array.from(this.attachedTabs),
              hasIncognitoTab: this.hasIncognitoTab,
            };
          }

          await saveCheckpoint('running', turnCount);

          if (!outcome.receipt.ok && !outcome.countSkipError) {
            consecutiveErrors += 1;
          } else if (outcome.receipt.ok) {
            consecutiveErrors = 0;
          }

          if (consecutiveErrors >= ctx.maxConsecutiveErrors) {
            const detail = `Circuit breaker triggered: ${consecutiveErrors} consecutive tool errors.`;
            this.emit({
              type: 'circuit_breaker',
              sessionId: ctx.sessionId,
              reason: 'CONSECUTIVE_ERRORS_EXCEEDED',
              detail,
            });
            await saveCheckpoint(
              'aborted',
              turnCount,
              'CONSECUTIVE_ERRORS_EXCEEDED',
            );
            this.emit({
              type: 'run_aborted',
              sessionId: ctx.sessionId,
              stopReason: 'CONSECUTIVE_ERRORS_EXCEEDED',
              detail,
            });
            return {
              sessionId: ctx.sessionId,
              status: 'aborted',
              stopReason: 'CONSECUTIVE_ERRORS_EXCEEDED',
              finalText,
              turnCount,
              receipts,
              attachedTabIds: Array.from(this.attachedTabs),
              hasIncognitoTab: this.hasIncognitoTab,
            };
          }

          if (outcome.noEffectRef) {
            const nextNoEffect =
              (noEffectByRef.get(outcome.noEffectRef) ?? 0) + 1;
            noEffectByRef.set(outcome.noEffectRef, nextNoEffect);
            if (nextNoEffect >= ctx.maxNoEffectRetries) {
              const detail = `Circuit breaker triggered: ${nextNoEffect} consecutive no-effect retries on ref "${outcome.noEffectRef}".`;
              this.emit({
                type: 'circuit_breaker',
                sessionId: ctx.sessionId,
                reason: 'NO_EFFECT_RETRIES_EXCEEDED',
                detail,
              });
              await saveCheckpoint(
                'aborted',
                turnCount,
                'NO_EFFECT_RETRIES_EXCEEDED',
              );
              this.emit({
                type: 'run_aborted',
                sessionId: ctx.sessionId,
                stopReason: 'NO_EFFECT_RETRIES_EXCEEDED',
                detail,
              });
              return {
                sessionId: ctx.sessionId,
                status: 'aborted',
                stopReason: 'NO_EFFECT_RETRIES_EXCEEDED',
                finalText,
                turnCount,
                receipts,
                attachedTabIds: Array.from(this.attachedTabs),
                hasIncognitoTab: this.hasIncognitoTab,
              };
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
          sessionId: ctx.sessionId,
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
      this.activeDnrManager = null;
      this.activeAbortController = null;
      this.activeDriver = null;
      this.activeSessionId = null;
    }
  }

  private async executeValidatedTool(params: {
    sessionId: string;
    turn: number;
    toolCallId: string;
    tool: CompiledToolName;
    args: Record<string, unknown>;
    targetTabId: number;
    driver: BrowserDriver;
    domainPolicy: DomainPolicyConfig;
    promptFramer: PromptFramer;
    signal: AbortSignal;
    onUpdateActiveTab: (newTabId: number) => void;
    onPauseStatus: (status: AgentRunStatus) => Promise<void>;
  }): Promise<{
    receipt: CheckpointToolReceipt;
    framedContent: string;
    screenshot?: ScreenshotResult;
    noEffectRef?: string;
    changedRef?: string;
    countSkipError?: boolean;
    abortReason?: 'TARGET_CHANGED' | 'USER_ABORTED';
  }> {
    const {
      sessionId,
      turn,
      toolCallId,
      tool,
      args,
      targetTabId,
      driver,
      domainPolicy,
      promptFramer,
      signal,
    } = params;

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
            sessionId,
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
          for (const id of this.attachedTabs) {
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
              this.attachedTabs.delete(id);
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
            const classification = classifyAction(
              { targetUrl: url, pageUrl: '' },
              { action: 'manage_tabs', targetUrl: url },
            );
            if (classification.level === 'confirm') {
              await params.onPauseStatus('awaiting_confirmation');
              const hitl = await this.requestHitl(
                {
                  id: createId('hitl'),
                  sessionId,
                  kind: 'confirm',
                  tool: 'manage_tabs',
                  reasons: classification.reasons,
                  summary: `Open new tab at ${redactUrl(url)}`,
                  target: classification.snapshot,
                },
                signal,
              );
              if (!hitl.approved) {
                return makeErrorOutcome(
                  'USER_REJECTED',
                  hitl.reason ?? 'User rejected tab creation.',
                  { countSkipError: true },
                );
              }
            }
          }

          const res = await driver.manageTabs({
            action: 'create',
            url,
            active: typeof args.active === 'boolean' ? args.active : true,
          });
          if (res.tab && res.tab.tabId >= 0) {
            if (res.tab.incognito) {
              this.hasIncognitoTab = true;
            }
            this.attachedTabs.add(res.tab.tabId);
            params.onUpdateActiveTab(res.tab.tabId);
            if (this.activeDnrManager?.isActive()) {
              await this.activeDnrManager.setTrackedTabIds([
                ...this.attachedTabs,
              ]);
            }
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

        // activate or close must target an explicitly attached tab
        const requestedTabId = args.tabId as number;
        if (!this.attachedTabs.has(requestedTabId)) {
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
          this.attachedTabs.delete(requestedTabId);
          this.lastSnapshots.delete(requestedTabId);
          if (this.activeDnrManager?.isActive()) {
            await this.activeDnrManager.setTrackedTabIds([
              ...this.attachedTabs,
            ]);
          }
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

      // All remaining tools target an attached tab
      if (!this.attachedTabs.has(targetTabId)) {
        return makeErrorOutcome(
          'TAB_NOT_ATTACHED',
          `Tab ${targetTabId} is not attached to this agent session.`,
        );
      }

      const tab = await this.tabs.get(targetTabId);
      if (tab.incognito === true) {
        this.hasIncognitoTab = true;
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
        this.lastSnapshots.set(targetTabId, snapshot);

        const redactedPayload = toRedactedSnapshotPayload(snapshot);
        const dialogMessages = snapshot.dialogEvents.map(
          (d) => `${d.kind}: ${d.message} (returned ${String(d.returnValue)})`,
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

        if (classification.level === 'takeover') {
          await params.onPauseStatus('awaiting_takeover');
          const hitl = await this.requestHitl(
            {
              id: createId('hitl'),
              sessionId,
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
              hitl.reason ?? 'User cancelled takeover.',
              { countSkipError: true },
            );
          }
          const takeoverMsg = {
            ok: true,
            takeoverCompleted: true,
            note: 'Human takeover completed. Call read_page to inspect the current state.',
          };
          return {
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
          };
        }

        if (classification.level === 'confirm') {
          await params.onPauseStatus('awaiting_confirmation');
          const hitl = await this.requestHitl(
            {
              id: createId('hitl'),
              sessionId,
              kind: 'confirm',
              tool,
              tabId: targetTabId,
              reasons: classification.reasons,
              summary: `Navigate to cross-origin URL ${redactUrl(destUrl)}`,
              target: classification.snapshot,
            },
            signal,
          );
          if (!hitl.approved) {
            return makeErrorOutcome(
              'USER_REJECTED',
              hitl.reason ?? 'User rejected navigation.',
              { countSkipError: true },
            );
          }
        }

        const navRes = await driver.navigate({
          tabId: targetTabId,
          url: destUrl,
          waitUntil:
            args.waitUntil === 'domcontentloaded'
              ? 'domcontentloaded'
              : 'complete',
        });
        this.lastSnapshots.delete(targetTabId);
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
      let baselineSnapshot = this.lastSnapshots.get(targetTabId);
      let fetchedBaselineThisCall = false;

      if (
        !baselineSnapshot ||
        (ref && !baselineSnapshot.elements.some((e) => e.ref === ref))
      ) {
        baselineSnapshot = await driver.readPage(targetTabId);
        this.lastSnapshots.set(targetTabId, baselineSnapshot);
        fetchedBaselineThisCall = true;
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
            sessionId,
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
        this.lastSnapshots.delete(targetTabId);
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
            sessionId,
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

      // INV-005: TOCTOU re-verify immediately prior to dispatch against live DOM
      const needsLiveReverify =
        !fetchedBaselineThisCall || classification.level === 'confirm';
      if (needsLiveReverify) {
        const liveSnapshot = await driver.readPage(targetTabId);
        this.lastSnapshots.set(targetTabId, liveSnapshot);

        const liveTargetMissing =
          ref !== undefined &&
          !liveSnapshot.elements.some((e) => e.ref === ref);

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
            sessionId,
            tool,
            ref: ref ?? 'document',
            reason: toctou.reason,
            changes: toctou.changes,
          });
          return makeErrorOutcome('TARGET_CHANGED', toctou.reason, {
            abortReason: 'TARGET_CHANGED',
          });
        }
      }

      const command = buildActuatorCommand(tool, args);
      const rawReceipt = await driver.actuate(targetTabId, command);
      this.lastSnapshots.delete(targetTabId);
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
