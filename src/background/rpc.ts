import {
  type ActuatorCommand,
  type AgentMode,
  type BrowserDriver,
  COMPILED_TOOLS,
  type CompiledToolName,
  type FileUploadPayload,
  type ManageTabsParams,
  MUTATING_TOOLS,
  type ReadPageOptions,
  type RpcRequest,
  type RpcResponse,
  type ScreenshotOptions,
} from '../driver/types';
import {
  DriverPermissionError,
  RestrictedSurfaceError,
  TabNotActiveError,
} from '../driver/zero-cdp-driver';

export const RPC_CHANNEL = 'byok:tool-rpc' as const;
export const CONTROL_RPC_CHANNEL = 'byok:session-control' as const;

export interface RpcEnvelope extends RpcRequest {
  channel: typeof RPC_CHANNEL;
}

export type SessionControlAction =
  | 'set_session_mode'
  | 'get_session_mode'
  | 'clear_session';

export interface SessionControlEnvelope {
  channel: typeof CONTROL_RPC_CHANNEL;
  id: string;
  action: SessionControlAction;
  sessionId: string;
  mode?: AgentMode;
}

/**
 * Background-owned authoritative session mode store (INV-003).
 * Defaults every unknown or newly created sessionId to 'read'.
 * Only explicit trusted control RPCs may transition a session to 'act'.
 */
export class SessionModeStore {
  private readonly modes = new Map<string, AgentMode>();

  getMode(sessionId: string): AgentMode {
    return this.modes.get(sessionId) ?? 'read';
  }

  setMode(sessionId: string, mode: AgentMode): void {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
      throw new Error('sessionId must be a non-empty string.');
    }
    if (mode !== 'read' && mode !== 'act') {
      throw new Error(`Invalid session mode "${String(mode)}".`);
    }
    this.modes.set(sessionId, mode);
  }

  clearSession(sessionId: string): void {
    this.modes.delete(sessionId);
  }
}

const COMPILED_TOOL_SET: ReadonlySet<string> = new Set(COMPILED_TOOLS);
const MUTATING_TOOL_SET: ReadonlySet<string> = new Set(MUTATING_TOOLS);
const REF_PATTERN = /^f\d+_e\d+$/;

export function isCompiledTool(tool: unknown): tool is CompiledToolName {
  return typeof tool === 'string' && COMPILED_TOOL_SET.has(tool);
}

export function isMutatingTool(tool: CompiledToolName): boolean {
  return MUTATING_TOOL_SET.has(tool);
}

export function isRpcEnvelope(value: unknown): value is RpcEnvelope {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return v.channel === RPC_CHANNEL && typeof v.id === 'string';
}

export function isControlRpcEnvelope(
  value: unknown,
): value is SessionControlEnvelope {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return v.channel === CONTROL_RPC_CHANNEL && typeof v.id === 'string';
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return 'Unknown driver error';
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function isValidTabId(tabId: unknown): tabId is number {
  return typeof tabId === 'number' && Number.isInteger(tabId) && tabId >= 0;
}

function isValidRef(ref: unknown): ref is string {
  return typeof ref === 'string' && REF_PATTERN.test(ref);
}

function fail(
  id: string,
  code: Extract<RpcResponse, { ok: false }>['error']['code'],
  message: string,
): RpcResponse {
  return { id, ok: false, error: { code, message } };
}

function parseReadPageOptions(
  payload: Record<string, unknown>,
): ReadPageOptions {
  const opts: ReadPageOptions = {};
  if (typeof payload.maxElements === 'number' && payload.maxElements > 0) {
    opts.maxElements = Math.floor(payload.maxElements);
  }
  if (typeof payload.includeHidden === 'boolean') {
    opts.includeHidden = payload.includeHidden;
  }
  return opts;
}

function parseScreenshotOptions(
  payload: Record<string, unknown>,
): ScreenshotOptions {
  const opts: ScreenshotOptions = {};
  if (typeof payload.maxDimension === 'number' && payload.maxDimension > 0) {
    opts.maxDimension = Math.floor(payload.maxDimension);
  }
  if (payload.format === 'png' || payload.format === 'jpeg') {
    opts.format = payload.format;
  }
  if (typeof payload.quality === 'number') {
    opts.quality = payload.quality;
  }
  return opts;
}

function parseFileUploads(raw: unknown): FileUploadPayload[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const parsed: FileUploadPayload[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const obj = item as Record<string, unknown>;
    if (typeof obj.name !== 'string' || obj.name.length === 0) return null;
    if (typeof obj.mimeType !== 'string') return null;
    if (obj.bytesBase64 !== undefined && typeof obj.bytesBase64 !== 'string') {
      return null;
    }
    if (
      obj.chunksBase64 !== undefined &&
      (!Array.isArray(obj.chunksBase64) ||
        !obj.chunksBase64.every((c) => typeof c === 'string'))
    ) {
      return null;
    }
    parsed.push({
      name: obj.name,
      mimeType: obj.mimeType,
      bytesBase64: obj.bytesBase64,
      chunksBase64: obj.chunksBase64 as string[] | undefined,
    });
  }
  return parsed;
}

export function handleControlRpc(
  req: {
    id: string;
    action: unknown;
    sessionId?: unknown;
    mode?: unknown;
  },
  sessionStore: SessionModeStore,
): RpcResponse {
  const id = typeof req.id === 'string' ? req.id : '';
  if (typeof req.sessionId !== 'string' || req.sessionId.trim().length === 0) {
    return fail(
      id,
      'INVALID_PAYLOAD',
      'Session control RPC requires a non-empty sessionId.',
    );
  }
  const sessionId = req.sessionId;

  switch (req.action) {
    case 'set_session_mode': {
      if (req.mode !== 'read' && req.mode !== 'act') {
        return fail(
          id,
          'INVALID_PAYLOAD',
          'set_session_mode requires mode "read" or "act".',
        );
      }
      sessionStore.setMode(sessionId, req.mode);
      return {
        id,
        ok: true,
        result: { sessionId, mode: req.mode },
      };
    }

    case 'get_session_mode': {
      return {
        id,
        ok: true,
        result: { sessionId, mode: sessionStore.getMode(sessionId) },
      };
    }

    case 'clear_session': {
      sessionStore.clearSession(sessionId);
      return {
        id,
        ok: true,
        result: { sessionId, cleared: true },
      };
    }

    default:
      return fail(
        id,
        'INVALID_PAYLOAD',
        `Unknown session control action "${String(req.action)}".`,
      );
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

  if (!isCompiledTool(req.tool)) {
    return fail(
      id,
      'UNKNOWN_TOOL',
      `Tool "${String(req.tool)}" is not in the compiled tool allowlist (INV-002).`,
    );
  }

  const hasValidSessionId =
    typeof req.sessionId === 'string' && req.sessionId.trim().length > 0;
  const authoritativeMode: AgentMode = hasValidSessionId
    ? sessionStore.getMode(req.sessionId as string)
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

  const payload = asRecord(req.payload);

  try {
    switch (req.tool) {
      case 'read_page': {
        if (!isValidTabId(req.tabId)) {
          return fail(
            id,
            'INVALID_PAYLOAD',
            'read_page requires a valid tabId.',
          );
        }
        const snapshot = await driver.readPage(
          req.tabId,
          parseReadPageOptions(payload),
        );
        return { id, ok: true, result: snapshot };
      }

      case 'capture_view': {
        if (!isValidTabId(req.tabId)) {
          return fail(
            id,
            'INVALID_PAYLOAD',
            'capture_view requires a valid tabId.',
          );
        }
        const shot = await driver.captureView(
          req.tabId,
          parseScreenshotOptions(payload),
        );
        return { id, ok: true, result: shot };
      }

      case 'ask_user': {
        return {
          id,
          ok: true,
          result: {
            acknowledged: true,
            prompt:
              typeof payload.prompt === 'string' ? payload.prompt : undefined,
          },
        };
      }

      case 'scroll': {
        if (!isValidTabId(req.tabId)) {
          return fail(id, 'INVALID_PAYLOAD', 'scroll requires a valid tabId.');
        }
        if (payload.ref !== undefined && !isValidRef(payload.ref)) {
          return fail(
            id,
            'INVALID_PAYLOAD',
            'scroll ref must match frame-scoped format f{frameId}_e{n}.',
          );
        }
        const command: ActuatorCommand = {
          kind: 'scroll',
          ref: payload.ref as string | undefined,
          direction:
            payload.direction === 'up' ||
            payload.direction === 'down' ||
            payload.direction === 'left' ||
            payload.direction === 'right'
              ? payload.direction
              : undefined,
          deltaX:
            typeof payload.deltaX === 'number' ? payload.deltaX : undefined,
          deltaY:
            typeof payload.deltaY === 'number' ? payload.deltaY : undefined,
          amount:
            typeof payload.amount === 'number' ? payload.amount : undefined,
        };
        const receipt = await driver.actuate(req.tabId, command);
        return { id, ok: true, result: receipt };
      }

      case 'click': {
        if (!isValidTabId(req.tabId) || !isValidRef(payload.ref)) {
          return fail(
            id,
            'INVALID_PAYLOAD',
            'click requires a valid tabId and frame-scoped ref.',
          );
        }
        const command: ActuatorCommand = {
          kind: 'click',
          ref: payload.ref,
          button:
            payload.button === 'left' ||
            payload.button === 'right' ||
            payload.button === 'middle'
              ? payload.button
              : undefined,
          clickCount:
            payload.clickCount === 1 || payload.clickCount === 2
              ? payload.clickCount
              : undefined,
        };
        const receipt = await driver.actuate(req.tabId, command);
        return { id, ok: true, result: receipt };
      }

      case 'type_text': {
        if (
          !isValidTabId(req.tabId) ||
          !isValidRef(payload.ref) ||
          typeof payload.text !== 'string'
        ) {
          return fail(
            id,
            'INVALID_PAYLOAD',
            'type_text requires a valid tabId, frame-scoped ref, and text string.',
          );
        }
        const command: ActuatorCommand = {
          kind: 'type_text',
          ref: payload.ref,
          text: payload.text,
          clear: typeof payload.clear === 'boolean' ? payload.clear : undefined,
          pressEnter:
            typeof payload.pressEnter === 'boolean'
              ? payload.pressEnter
              : undefined,
        };
        const receipt = await driver.actuate(req.tabId, command);
        return { id, ok: true, result: receipt };
      }

      case 'select_option': {
        if (!isValidTabId(req.tabId) || !isValidRef(payload.ref)) {
          return fail(
            id,
            'INVALID_PAYLOAD',
            'select_option requires a valid tabId and frame-scoped ref.',
          );
        }
        const hasValue = typeof payload.value === 'string';
        const hasLabel = typeof payload.label === 'string';
        const hasValues =
          Array.isArray(payload.values) &&
          payload.values.every((v) => typeof v === 'string');
        if (!hasValue && !hasLabel && !hasValues) {
          return fail(
            id,
            'INVALID_PAYLOAD',
            'select_option requires value, label, or values[].',
          );
        }
        const command: ActuatorCommand = {
          kind: 'select_option',
          ref: payload.ref,
          value: hasValue ? (payload.value as string) : undefined,
          label: hasLabel ? (payload.label as string) : undefined,
          values: hasValues ? (payload.values as string[]) : undefined,
        };
        const receipt = await driver.actuate(req.tabId, command);
        return { id, ok: true, result: receipt };
      }

      case 'press_key': {
        if (
          !isValidTabId(req.tabId) ||
          typeof payload.key !== 'string' ||
          payload.key.length === 0
        ) {
          return fail(
            id,
            'INVALID_PAYLOAD',
            'press_key requires a valid tabId and non-empty key.',
          );
        }
        if (payload.ref !== undefined && !isValidRef(payload.ref)) {
          return fail(
            id,
            'INVALID_PAYLOAD',
            'press_key ref must match frame-scoped format f{frameId}_e{n}.',
          );
        }
        const mods = asRecord(payload.modifiers);
        const command: ActuatorCommand = {
          kind: 'press_key',
          key: payload.key,
          ref: payload.ref as string | undefined,
          code: typeof payload.code === 'string' ? payload.code : undefined,
          modifiers:
            payload.modifiers !== undefined
              ? {
                  ctrl: Boolean(mods.ctrl),
                  alt: Boolean(mods.alt),
                  shift: Boolean(mods.shift),
                  meta: Boolean(mods.meta),
                }
              : undefined,
        };
        const receipt = await driver.actuate(req.tabId, command);
        return { id, ok: true, result: receipt };
      }

      case 'upload_file': {
        if (!isValidTabId(req.tabId) || !isValidRef(payload.ref)) {
          return fail(
            id,
            'INVALID_PAYLOAD',
            'upload_file requires a valid tabId and frame-scoped ref.',
          );
        }
        const files = parseFileUploads(payload.files);
        if (!files) {
          return fail(
            id,
            'INVALID_PAYLOAD',
            'upload_file requires a non-empty files[] array with name and mimeType.',
          );
        }
        const command: ActuatorCommand = {
          kind: 'upload_file',
          ref: payload.ref,
          files,
        };
        const receipt = await driver.actuate(req.tabId, command);
        return { id, ok: true, result: receipt };
      }

      case 'navigate': {
        if (!isValidTabId(req.tabId) || typeof payload.url !== 'string') {
          return fail(
            id,
            'INVALID_PAYLOAD',
            'navigate requires a valid tabId and url string.',
          );
        }
        const result = await driver.navigate({
          tabId: req.tabId,
          url: payload.url,
          waitUntil:
            payload.waitUntil === 'domcontentloaded'
              ? 'domcontentloaded'
              : 'complete',
        });
        return { id, ok: true, result };
      }

      case 'manage_tabs': {
        const action = payload.action;
        if (
          action !== 'create' &&
          action !== 'activate' &&
          action !== 'close' &&
          action !== 'list'
        ) {
          return fail(
            id,
            'INVALID_PAYLOAD',
            'manage_tabs requires action: create | activate | close | list.',
          );
        }
        if (
          (action === 'activate' || action === 'close') &&
          !isValidTabId(payload.tabId)
        ) {
          return fail(
            id,
            'INVALID_PAYLOAD',
            `manage_tabs "${action}" requires a valid tabId.`,
          );
        }
        const params: ManageTabsParams = {
          action,
          tabId: isValidTabId(payload.tabId) ? payload.tabId : undefined,
          url: typeof payload.url === 'string' ? payload.url : undefined,
          active:
            typeof payload.active === 'boolean' ? payload.active : undefined,
        };
        const result = await driver.manageTabs(params);
        return { id, ok: true, result };
      }
    }
  } catch (err) {
    const message = getErrorMessage(err);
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
}
