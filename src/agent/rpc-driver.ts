import { browser } from 'wxt/browser';
import {
  CONTROL_RPC_CHANNEL,
  RPC_CHANNEL,
  type SessionControlAction,
  type SessionControlEnvelope,
} from '../background/rpc';
import type {
  ActionReceipt,
  ActuatorCommand,
  AgentMode,
  BrowserDriver,
  CompiledToolName,
  ManageTabsParams,
  ManageTabsResult,
  NavigateParams,
  PageSnapshot,
  ReadPageOptions,
  RpcResponse,
  ScreenshotOptions,
  ScreenshotResult,
} from '../driver/types';
import type { LlmClient } from '../llm/client';
import {
  LlmError,
  type LlmProviderTarget,
  type LlmRequest,
  type LlmResponse,
  type LlmToolDefinition,
} from '../llm/types';
import {
  getProviderProfile,
  type ProviderId,
  resolveProviderBaseUrl,
} from '../providers/registry';
import type { DomainPolicyConfig } from '../safety/domain-policy';
import type { PromptFramer } from '../safety/prompt-framing';
import { getErrorMessage } from '../shared/errors';
import { isPlainObject } from '../shared/guards';
import { type VaultStore, VaultUninitializedError } from '../vault/vault-store';
import {
  type ActiveRunState,
  AgentCredentialError,
  createAgentId,
  type LoopMutableState,
  type OrchestratorEvent,
  type RunBaseOptions,
} from './types';

export interface RpcBrowserDriver extends BrowserDriver {
  setSessionMode: (mode: AgentMode) => Promise<void>;
  clearSession: () => Promise<void>;
}

function isModeAwareDriver(driver: BrowserDriver): driver is BrowserDriver & {
  setSessionMode: (mode: AgentMode) => Promise<void>;
} {
  return (
    'setSessionMode' in driver &&
    typeof (driver as { setSessionMode?: unknown }).setSessionMode ===
      'function'
  );
}

function isSessionClearableDriver(
  driver: BrowserDriver,
): driver is BrowserDriver & { clearSession: () => Promise<void> } {
  return (
    'clearSession' in driver &&
    typeof (driver as { clearSession?: unknown }).clearSession === 'function'
  );
}

async function sendRpcMessage<T>(message: unknown): Promise<T> {
  const response = (await browser.runtime.sendMessage(
    message,
  )) as RpcResponse<T>;
  if (!isPlainObject(response) || typeof response.ok !== 'boolean') {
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
 * Side-panel BrowserDriver proxy that routes tool and session-control calls
 * to the background RPC router (`byok:tool-rpc` / `byok:session-control`).
 */
export function createRpcBrowserDriver(
  sessionId: string,
  getMode: () => AgentMode,
): RpcBrowserDriver {
  const attached = new Set<number>();
  const callControl = (
    action: SessionControlAction,
    extra: { mode?: AgentMode; tabId?: number } = {},
  ): Promise<void> =>
    sendRpcMessage({
      channel: CONTROL_RPC_CHANNEL,
      id: createAgentId('ctrl'),
      action,
      sessionId,
      ...extra,
    } satisfies SessionControlEnvelope);

  const callTool = <T>(
    tool: CompiledToolName,
    tabId: number | undefined,
    payload: unknown,
  ): Promise<T> =>
    sendRpcMessage<T>({
      channel: RPC_CHANNEL,
      id: createAgentId('rpc'),
      sessionId,
      mode: getMode(),
      tool,
      tabId,
      payload,
    });

  return {
    setSessionMode: (mode) => callControl('set_session_mode', { mode }),
    async clearSession(): Promise<void> {
      attached.clear();
      await callControl('clear_session');
    },
    async attachTab(tabId: number): Promise<void> {
      await callControl('attach_tab', { tabId });
      attached.add(tabId);
    },
    async detachTab(tabId: number): Promise<void> {
      try {
        await callControl('detach_tab', { tabId });
      } finally {
        attached.delete(tabId);
      }
    },
    getAttachedTabs: () => attached,
    readPage: (tabId, options?: ReadPageOptions) =>
      callTool<PageSnapshot>('read_page', tabId, options ?? {}),
    actuate: (tabId, command: ActuatorCommand) =>
      callTool<ActionReceipt>(command.kind, tabId, command),
    navigate: (params: NavigateParams) =>
      callTool<{ url: string; title: string }>('navigate', params.tabId, {
        url: params.url,
        waitUntil: params.waitUntil,
      }),
    manageTabs: (params: ManageTabsParams) =>
      callTool<ManageTabsResult>('manage_tabs', undefined, params),
    captureView: (tabId, options?: ScreenshotOptions) =>
      callTool<ScreenshotResult>('capture_view', tabId, options ?? {}),
  };
}

export async function syncModeWithDriver(
  mode: AgentMode,
  driver: BrowserDriver,
): Promise<void> {
  if (isModeAwareDriver(driver)) await driver.setSessionMode(mode);
}

export async function clearSessionWithDriver(
  driver: BrowserDriver,
): Promise<void> {
  if (isSessionClearableDriver(driver)) {
    await driver.clearSession().catch(() => {});
  }
}

export async function initializeRunStateAndTarget(params: {
  sessionId: string;
  mode: AgentMode;
  domainPolicy: DomainPolicyConfig;
  promptFramer: PromptFramer;
  hasIncognitoTab?: boolean;
  customDriver?: BrowserDriver;
  vaultStore: VaultStore;
  options: RunBaseOptions;
  setRun: (run: ActiveRunState) => void;
}): Promise<{ runState: ActiveRunState; target: LlmProviderTarget }> {
  let runRef: ActiveRunState | undefined;
  const driver =
    params.customDriver ??
    createRpcBrowserDriver(params.sessionId, () => runRef?.mode ?? params.mode);
  const runState: ActiveRunState = {
    sessionId: params.sessionId,
    mode: params.mode,
    domainPolicy: params.domainPolicy,
    driver,
    promptFramer: params.promptFramer,
    attachedTabs: new Set<number>(),
    lastSnapshots: new Map(),
    hasIncognitoTab: params.hasIncognitoTab ?? false,
    lastKnownUrl: '',
    abortController: new AbortController(),
    dnrManager: null,
  };
  runRef = runState;
  params.setRun(runState);

  const target = await resolveLlmTargetFromVault(
    params.options,
    params.vaultStore,
  );
  await syncModeWithDriver(params.mode, runState.driver);
  return { runState, target };
}

export function createFreshLoopContext(
  goal: string,
  activeTabId: number,
  target: LlmProviderTarget,
  initial: { messages: LlmRequest['messages']; messageTurns: number[] },
  options: RunBaseOptions,
) {
  return {
    goal,
    activeTabId,
    resumed: false,
    target,
    messages: initial.messages,
    messageTurns: initial.messageTurns,
    receipts: [],
    initialTurnCount: 0,
    initialConsecutiveErrors: 0,
    initialNoEffectByRef: new Map<string, number>(),
    createdAt: Date.now(),
    options,
  };
}

export async function tryStreamAssistantTurn(params: {
  llmClient: LlmClient;
  run: ActiveRunState;
  target: LlmProviderTarget;
  state: LoopMutableState;
  tools: LlmToolDefinition[];
  options: RunBaseOptions;
  emit: (event: OrchestratorEvent) => void;
}): Promise<
  | { readonly ok: true; readonly response: LlmResponse }
  | { readonly ok: false; readonly aborted: true }
  | {
      readonly ok: false;
      readonly aborted: false;
      readonly message: string;
      readonly remediationHint?: string;
    }
> {
  const { llmClient, run, state, options, emit } = params;
  const nextTurn = state.turnCount + 1;
  const request: LlmRequest = {
    target: params.target,
    messages: state.messages,
    tools: params.tools,
    temperature: options.temperature,
    maxTokens: options.maxTokens,
    signal: run.abortController.signal,
    ...(options.mockScript ? { mockScript: options.mockScript } : {}),
  };
  try {
    let response: LlmResponse | undefined;
    for await (const ev of llmClient.stream(request)) {
      if (ev.type === 'text_delta')
        emit({
          type: 'text_delta',
          sessionId: run.sessionId,
          turn: nextTurn,
          text: ev.text,
        });
      else if (ev.type === 'reasoning_delta')
        emit({
          type: 'reasoning_delta',
          sessionId: run.sessionId,
          turn: nextTurn,
          text: ev.text,
        });
      else if (ev.type === 'tool_call_start')
        emit({
          type: 'tool_call_start',
          sessionId: run.sessionId,
          turn: nextTurn,
          id: ev.id,
          name: ev.name,
        });
      else if (ev.type === 'tool_call_delta')
        emit({
          type: 'tool_call_delta',
          sessionId: run.sessionId,
          turn: nextTurn,
          id: ev.id,
          argumentsDelta: ev.argumentsDelta,
        });
      else if (ev.type === 'tool_call_done')
        emit({
          type: 'tool_call_done',
          sessionId: run.sessionId,
          turn: nextTurn,
          toolCall: ev.toolCall,
        });
      else if (ev.type === 'done') response = ev.response;
    }
    if (!response)
      throw new Error('LLM stream ended without a final response.');
    state.turnCount = nextTurn;
    state.messages.push({
      role: 'assistant',
      content: response.text,
      ...(response.reasoning ? { reasoning: response.reasoning } : {}),
      ...(response.toolCalls.length > 0
        ? { toolCalls: response.toolCalls }
        : {}),
    });
    state.messageTurns.push(state.turnCount);
    return { ok: true, response };
  } catch (err) {
    if (
      run.abortController.signal.aborted ||
      (err instanceof LlmError && err.code === 'ABORTED')
    ) {
      return { ok: false, aborted: true };
    }
    return {
      ok: false,
      aborted: false,
      message: getErrorMessage(err, 0),
      remediationHint:
        err instanceof LlmError ? err.remediationHint : undefined,
    };
  }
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
  if (params.target) return params.target;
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
  const headers: Record<string, string> = { ...(credential?.headers ?? {}) };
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
