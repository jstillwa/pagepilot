import { browser } from 'wxt/browser';
import {
  isCompiledToolName,
  isMutatingTool,
  isValidTabId,
  parseToolPayload,
  toActuatorCommand,
} from '../driver/tool-contract';
import type {
  AgentMode,
  BrowserDriver,
  RpcErrorCode,
  RpcRequest,
  RpcResponse,
} from '../driver/types';
import {
  DriverPermissionError,
  RestrictedSurfaceError,
  TabNotActiveError,
} from '../driver/zero-cdp-driver';
import { getErrorMessage } from '../shared/errors';
import { isNonEmptyString, isPlainObject } from '../shared/guards';
import {
  applyTrustedContextsAccessLevel,
  type StorageAreaLike,
} from '../vault/storage-access';

export const RPC_CHANNEL = 'byok:tool-rpc' as const;
export const CONTROL_RPC_CHANNEL = 'byok:session-control' as const;
const SESSION_MODE_PREFIX = 'byok_session_mode_';

export interface RpcEnvelope extends RpcRequest {
  channel: typeof RPC_CHANNEL;
}

export type SessionControlAction =
  | 'set_session_mode'
  | 'clear_session'
  | 'attach_tab'
  | 'detach_tab';

export interface SessionControlEnvelope {
  channel: typeof CONTROL_RPC_CHANNEL;
  id: string;
  action: SessionControlAction;
  sessionId: string;
  mode?: AgentMode;
  tabId?: number;
}

function getSessionModeKey(sessionId: string): string {
  return `${SESSION_MODE_PREFIX}${sessionId}`;
}

function resolveDefaultSessionStorage(): StorageAreaLike | undefined {
  return (browser as { storage?: { session?: StorageAreaLike } }).storage
    ?.session;
}

/**
 * Background-owned authoritative session mode store (INV-003).
 * Defaults every unknown or newly created sessionId to 'read'.
 * Write-through backed by browser.storage.session so MV3 service worker restarts
 * preserve authoritative session modes while enforcing TRUSTED_CONTEXTS.
 */
export class SessionModeStore {
  private readonly modes = new Map<string, AgentMode>();
  private readonly customStorage?: StorageAreaLike;
  private accessLevelApplied = false;
  private writeTail: Promise<void> = Promise.resolve();

  constructor(sessionStorage?: StorageAreaLike) {
    this.customStorage = sessionStorage;
  }

  private getSessionStorage(): StorageAreaLike | undefined {
    return this.customStorage ?? resolveDefaultSessionStorage();
  }

  private enqueueWrite(op: () => Promise<void>): Promise<void> {
    const next = this.writeTail.then(op, op);
    this.writeTail = next.catch(() => {});
    return next;
  }

  private async ensureAccessLevel(session: StorageAreaLike): Promise<void> {
    if (this.accessLevelApplied) return;
    if (await applyTrustedContextsAccessLevel(session)) {
      this.accessLevelApplied = true;
    }
  }

  async getMode(sessionId: string): Promise<AgentMode> {
    if (!isNonEmptyString(sessionId)) return 'read';
    await this.writeTail;

    const session = this.getSessionStorage();
    if (session) {
      try {
        const key = getSessionModeKey(sessionId);
        const stored = await session.get(key);
        const val = stored[key];
        if (val === 'act' || val === 'read') {
          this.modes.set(sessionId, val);
          return val;
        }
        this.modes.delete(sessionId);
        return 'read';
      } catch {
        // Fall back to in-memory cache if session storage is unavailable.
      }
    }
    return this.modes.get(sessionId) ?? 'read';
  }

  async setMode(sessionId: string, mode: AgentMode): Promise<void> {
    if (!isNonEmptyString(sessionId)) {
      throw new Error('sessionId must be a non-empty string.');
    }
    if (mode !== 'read' && mode !== 'act') {
      throw new Error(`Invalid session mode "${String(mode)}".`);
    }

    await this.enqueueWrite(async () => {
      this.modes.set(sessionId, mode);
      const session = this.getSessionStorage();
      if (!session) return;
      await this.ensureAccessLevel(session);
      await session.set({ [getSessionModeKey(sessionId)]: mode });
    });
  }

  async clearSession(sessionId: string): Promise<void> {
    if (!isNonEmptyString(sessionId)) return;

    await this.enqueueWrite(async () => {
      this.modes.delete(sessionId);
      const session = this.getSessionStorage();
      if (!session) return;
      await session.remove(getSessionModeKey(sessionId));
    });
  }
}

export function isRpcEnvelope(value: unknown): value is RpcEnvelope {
  return (
    isPlainObject(value) &&
    value.channel === RPC_CHANNEL &&
    typeof value.id === 'string'
  );
}

export function isControlRpcEnvelope(
  value: unknown,
): value is SessionControlEnvelope {
  return (
    isPlainObject(value) &&
    value.channel === CONTROL_RPC_CHANNEL &&
    typeof value.id === 'string'
  );
}

function fail(id: string, code: RpcErrorCode, message: string): RpcResponse {
  return { id, ok: false, error: { code, message } };
}

function mapDriverError(id: string, err: unknown): RpcResponse {
  const message = getErrorMessage(err, 0, 'Unknown driver error');
  if (err instanceof RestrictedSurfaceError) {
    return fail(id, 'RESTRICTED_SURFACE', message);
  }
  if (err instanceof DriverPermissionError) {
    return fail(id, 'PERMISSION_DENIED', message);
  }
  if (err instanceof TabNotActiveError) {
    return fail(id, 'TAB_NOT_ACTIVE', message);
  }
  return fail(id, 'DRIVER_ERROR', message);
}

async function handleTabControl(
  id: string,
  action: 'attach_tab' | 'detach_tab',
  sessionId: string,
  tabId: unknown,
  driver: BrowserDriver | undefined,
): Promise<RpcResponse> {
  if (!isValidTabId(tabId)) {
    return fail(id, 'INVALID_PAYLOAD', `${action} requires a valid tabId.`);
  }
  if (!driver) {
    return fail(
      id,
      'DRIVER_ERROR',
      `BrowserDriver is unavailable for ${action}.`,
    );
  }
  if (action === 'attach_tab') {
    await driver.attachTab(tabId);
    return { id, ok: true, result: { sessionId, tabId, attached: true } };
  }
  await driver.detachTab(tabId);
  return { id, ok: true, result: { sessionId, tabId, detached: true } };
}

export async function handleControlRpc(
  req: {
    id: string;
    action: unknown;
    sessionId?: unknown;
    mode?: unknown;
    tabId?: unknown;
  },
  sessionStore: SessionModeStore,
  driver?: BrowserDriver,
): Promise<RpcResponse> {
  const id = typeof req.id === 'string' ? req.id : '';
  if (!isNonEmptyString(req.sessionId)) {
    return fail(
      id,
      'INVALID_PAYLOAD',
      'Session control RPC requires a non-empty sessionId.',
    );
  }
  const sessionId = req.sessionId;

  try {
    switch (req.action) {
      case 'set_session_mode': {
        if (req.mode !== 'read' && req.mode !== 'act') {
          return fail(
            id,
            'INVALID_PAYLOAD',
            'set_session_mode requires mode "read" or "act".',
          );
        }
        await sessionStore.setMode(sessionId, req.mode);
        return { id, ok: true, result: { sessionId, mode: req.mode } };
      }

      case 'clear_session': {
        await sessionStore.clearSession(sessionId);
        return { id, ok: true, result: { sessionId, cleared: true } };
      }

      case 'attach_tab':
      case 'detach_tab':
        return await handleTabControl(
          id,
          req.action,
          sessionId,
          req.tabId,
          driver,
        );

      default:
        return fail(
          id,
          'INVALID_PAYLOAD',
          `Unknown session control action "${String(req.action)}".`,
        );
    }
  } catch (err) {
    return mapDriverError(id, err);
  }
}

export async function handleToolRpc(
  req: {
    id: string;
    sessionId?: unknown;
    mode?: AgentMode | string;
    tool: string;
    tabId?: unknown;
    payload?: unknown;
  },
  driver: BrowserDriver,
  sessionStore: SessionModeStore = new SessionModeStore(),
): Promise<RpcResponse> {
  const id = typeof req.id === 'string' ? req.id : '';

  if (!isCompiledToolName(req.tool)) {
    return fail(
      id,
      'UNKNOWN_TOOL',
      `Tool "${String(req.tool)}" is not in the compiled tool allowlist (INV-002).`,
    );
  }

  const hasValidSessionId = isNonEmptyString(req.sessionId);
  const authoritativeMode: AgentMode = hasValidSessionId
    ? await sessionStore.getMode(req.sessionId as string)
    : 'read';

  // INV-003: Authoritative mode lives in background sessionStore (default 'read').
  // A caller cannot elevate mode via req.mode, and passing req.mode === 'read'
  // also fails closed.
  const isActAuthorized =
    hasValidSessionId && authoritativeMode === 'act' && req.mode !== 'read';

  if (!isActAuthorized && isMutatingTool(req.tool)) {
    return fail(
      id,
      'READ_MODE_FORBIDDEN',
      `Tool "${req.tool}" is forbidden when authoritative session mode is "${authoritativeMode}" (INV-003).`,
    );
  }

  if (!hasValidSessionId) {
    return fail(
      id,
      'INVALID_PAYLOAD',
      'Tool RPC requires a non-empty sessionId.',
    );
  }

  if (
    req.tool !== 'ask_user' &&
    req.tool !== 'manage_tabs' &&
    !isValidTabId(req.tabId)
  ) {
    return fail(id, 'INVALID_PAYLOAD', `${req.tool} requires a valid tabId.`);
  }

  if (req.payload !== undefined && !isPlainObject(req.payload)) {
    return fail(
      id,
      'INVALID_PAYLOAD',
      `${req.tool} payload must be a JSON object.`,
    );
  }

  const parsed = parseToolPayload(req.tool, req.payload);
  if (!parsed.ok) {
    return fail(id, 'INVALID_PAYLOAD', parsed.message);
  }

  const { call } = parsed;

  try {
    switch (call.tool) {
      case 'read_page':
        return {
          id,
          ok: true,
          result: await driver.readPage(req.tabId as number, call.payload),
        };

      case 'capture_view':
        return {
          id,
          ok: true,
          result: await driver.captureView(req.tabId as number, call.payload),
        };

      case 'ask_user':
        return {
          id,
          ok: true,
          result: { acknowledged: true, prompt: call.payload.prompt },
        };

      case 'navigate':
        return {
          id,
          ok: true,
          result: await driver.navigate({
            tabId: req.tabId as number,
            url: call.payload.url,
            waitUntil: call.payload.waitUntil ?? 'complete',
          }),
        };

      case 'manage_tabs':
        return {
          id,
          ok: true,
          result: await driver.manageTabs(call.payload),
        };

      case 'scroll':
      case 'click':
      case 'type_text':
      case 'select_option':
      case 'press_key':
      case 'upload_file':
        return {
          id,
          ok: true,
          result: await driver.actuate(
            req.tabId as number,
            toActuatorCommand(call),
          ),
        };
    }
  } catch (err) {
    return mapDriverError(id, err);
  }
}
