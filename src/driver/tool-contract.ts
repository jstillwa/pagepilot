import {
  isFiniteNumber,
  isNonNegativeInteger,
  isPlainObject,
} from '../shared/guards';
import {
  type ActuatorCommand,
  type AgentMode,
  COMPILED_TOOLS,
  type CompiledToolName,
  type FileUploadPayload,
  type ManageTabsParams,
  MUTATING_TOOLS,
  READ_ONLY_TOOLS,
  type ReadPageOptions,
  type ScreenshotOptions,
} from './types';

export const FRAME_REF_RE = /^f\d+_e\d+$/;
export const MAX_UPLOAD_FILES = 20;

const COMPILED_TOOL_SET: ReadonlySet<string> = new Set(COMPILED_TOOLS);
const READ_ONLY_TOOL_SET: ReadonlySet<string> = new Set(READ_ONLY_TOOLS);
const MUTATING_TOOL_SET: ReadonlySet<string> = new Set(MUTATING_TOOLS);
const DOM_ACTUATE_TOOLS = new Set<CompiledToolName>([
  'scroll',
  'click',
  'type_text',
  'select_option',
  'press_key',
  'upload_file',
]);

export type ToolPayloadByName = {
  read_page: ReadPageOptions;
  capture_view: ScreenshotOptions;
  ask_user: { prompt: string; reason?: string };
  scroll: {
    ref?: string;
    direction?: 'up' | 'down' | 'left' | 'right';
    deltaX?: number;
    deltaY?: number;
    amount?: number;
  };
  click: {
    ref: string;
    button?: 'left' | 'right' | 'middle';
    clickCount?: 1 | 2;
  };
  type_text: {
    ref: string;
    text: string;
    clear?: boolean;
    pressEnter?: boolean;
  };
  select_option: {
    ref: string;
    value?: string;
    label?: string;
    values?: string[];
  };
  press_key: {
    key: string;
    ref?: string;
    code?: string;
    modifiers?: {
      ctrl?: boolean;
      alt?: boolean;
      shift?: boolean;
      meta?: boolean;
    };
  };
  upload_file: { ref: string; files: FileUploadPayload[] };
  navigate: { url: string; waitUntil?: 'complete' | 'domcontentloaded' };
  manage_tabs: ManageTabsParams;
};

export type ParsedToolCall = {
  [K in CompiledToolName]: {
    readonly tool: K;
    readonly payload: ToolPayloadByName[K];
  };
}[CompiledToolName];

export type DomActuateToolName = ActuatorCommand['kind'];

export type ToolPayloadParseResult =
  | { readonly ok: true; readonly call: ParsedToolCall }
  | { readonly ok: false; readonly message: string };

export function isCompiledToolName(name: unknown): name is CompiledToolName {
  return typeof name === 'string' && COMPILED_TOOL_SET.has(name);
}

export function isMutatingTool(tool: CompiledToolName): boolean {
  return MUTATING_TOOL_SET.has(tool);
}

export function isToolAllowedInMode(
  name: string,
  mode: AgentMode,
): name is CompiledToolName {
  return (
    isCompiledToolName(name) && (mode === 'act' || READ_ONLY_TOOL_SET.has(name))
  );
}

export function isValidTabId(value: unknown): value is number {
  return isNonNegativeInteger(value);
}

export function isValidRef(value: unknown): value is string {
  return typeof value === 'string' && FRAME_REF_RE.test(value);
}

function failPayload(message: string): ToolPayloadParseResult {
  return { ok: false, message };
}

function okPayload<K extends CompiledToolName>(
  tool: K,
  payload: ToolPayloadByName[K],
): ToolPayloadParseResult {
  return { ok: true, call: { tool, payload } as ParsedToolCall };
}

function parseFileUploads(raw: unknown): FileUploadPayload[] | string {
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.length > MAX_UPLOAD_FILES
  ) {
    return `upload_file requires 1-${MAX_UPLOAD_FILES} file objects.`;
  }
  const files: FileUploadPayload[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return 'upload_file entries must be objects.';
    if (typeof item.name !== 'string' || item.name.length === 0) {
      return 'upload_file entries require a non-empty name.';
    }
    if (typeof item.mimeType !== 'string') {
      return 'upload_file entries require a mimeType string.';
    }
    if (
      item.bytesBase64 !== undefined &&
      typeof item.bytesBase64 !== 'string'
    ) {
      return 'upload_file bytesBase64 must be a string.';
    }
    if (
      item.chunksBase64 !== undefined &&
      (!Array.isArray(item.chunksBase64) ||
        !item.chunksBase64.every((c) => typeof c === 'string'))
    ) {
      return 'upload_file chunksBase64 must be an array of strings.';
    }
    const entry: FileUploadPayload = {
      name: item.name,
      mimeType: item.mimeType,
    };
    if (item.bytesBase64 !== undefined) entry.bytesBase64 = item.bytesBase64;
    if (item.chunksBase64 !== undefined) entry.chunksBase64 = item.chunksBase64;
    files.push(entry);
  }
  return files;
}

export function parseToolPayload(
  tool: CompiledToolName,
  rawPayload: unknown,
): ToolPayloadParseResult {
  if (rawPayload !== undefined && !isPlainObject(rawPayload)) {
    return failPayload(`Tool "${tool}" arguments must be a JSON object.`);
  }
  const raw = isPlainObject(rawPayload) ? rawPayload : {};

  if (
    DOM_ACTUATE_TOOLS.has(tool) &&
    Object.hasOwn(raw, 'url') &&
    raw.url !== undefined
  ) {
    return failPayload(`Tool "${tool}" does not accept a url argument.`);
  }

  switch (tool) {
    case 'read_page': {
      const payload: ReadPageOptions = {};
      if (isFiniteNumber(raw.maxElements) && raw.maxElements > 0) {
        payload.maxElements = Math.floor(raw.maxElements);
      }
      if (typeof raw.includeHidden === 'boolean') {
        payload.includeHidden = raw.includeHidden;
      }
      return okPayload('read_page', payload);
    }

    case 'capture_view': {
      const payload: ScreenshotOptions = {};
      if (isFiniteNumber(raw.maxDimension) && raw.maxDimension > 0) {
        payload.maxDimension = Math.floor(raw.maxDimension);
      }
      if (raw.format === 'png' || raw.format === 'jpeg') {
        payload.format = raw.format;
      }
      if (isFiniteNumber(raw.quality)) {
        payload.quality = raw.quality;
      }
      return okPayload('capture_view', payload);
    }

    case 'ask_user': {
      if (typeof raw.prompt !== 'string' || raw.prompt.trim().length === 0) {
        return failPayload('ask_user requires a non-empty prompt string.');
      }
      const payload: ToolPayloadByName['ask_user'] = { prompt: raw.prompt };
      if (typeof raw.reason === 'string') payload.reason = raw.reason;
      return okPayload('ask_user', payload);
    }

    case 'scroll': {
      if (raw.ref !== undefined && !isValidRef(raw.ref)) {
        return failPayload('scroll.ref must match format "f{frameId}_e{n}".');
      }
      const payload: ToolPayloadByName['scroll'] = {};
      if (raw.ref !== undefined) payload.ref = raw.ref;
      if (
        raw.direction === 'up' ||
        raw.direction === 'down' ||
        raw.direction === 'left' ||
        raw.direction === 'right'
      ) {
        payload.direction = raw.direction;
      }
      if (isFiniteNumber(raw.deltaX)) payload.deltaX = raw.deltaX;
      if (isFiniteNumber(raw.deltaY)) payload.deltaY = raw.deltaY;
      if (isFiniteNumber(raw.amount)) payload.amount = raw.amount;
      return okPayload('scroll', payload);
    }

    case 'click': {
      if (!isValidRef(raw.ref)) {
        return failPayload(
          'click requires a valid frame-scoped ref (f{frameId}_e{n}).',
        );
      }
      const payload: ToolPayloadByName['click'] = { ref: raw.ref };
      if (
        raw.button === 'left' ||
        raw.button === 'right' ||
        raw.button === 'middle'
      ) {
        payload.button = raw.button;
      }
      if (raw.clickCount === 1 || raw.clickCount === 2) {
        payload.clickCount = raw.clickCount;
      }
      return okPayload('click', payload);
    }

    case 'type_text': {
      if (!isValidRef(raw.ref) || typeof raw.text !== 'string') {
        return failPayload('type_text requires a valid ref and text string.');
      }
      const payload: ToolPayloadByName['type_text'] = {
        ref: raw.ref,
        text: raw.text,
      };
      if (typeof raw.clear === 'boolean') payload.clear = raw.clear;
      if (typeof raw.pressEnter === 'boolean') {
        payload.pressEnter = raw.pressEnter;
      }
      return okPayload('type_text', payload);
    }

    case 'select_option': {
      if (!isValidRef(raw.ref)) {
        return failPayload('select_option requires a valid frame-scoped ref.');
      }
      const hasValue = typeof raw.value === 'string';
      const hasLabel = typeof raw.label === 'string';
      const hasValues =
        Array.isArray(raw.values) &&
        raw.values.length > 0 &&
        raw.values.every((v) => typeof v === 'string');
      if (!hasValue && !hasLabel && !hasValues) {
        return failPayload('select_option requires value, label, or values[].');
      }
      const payload: ToolPayloadByName['select_option'] = { ref: raw.ref };
      if (hasValue) payload.value = raw.value as string;
      if (hasLabel) payload.label = raw.label as string;
      if (hasValues) payload.values = raw.values as string[];
      return okPayload('select_option', payload);
    }

    case 'press_key': {
      if (typeof raw.key !== 'string' || raw.key.length === 0) {
        return failPayload('press_key requires a non-empty key string.');
      }
      if (raw.ref !== undefined && !isValidRef(raw.ref)) {
        return failPayload(
          'press_key.ref must match format "f{frameId}_e{n}".',
        );
      }
      const payload: ToolPayloadByName['press_key'] = { key: raw.key };
      if (raw.ref !== undefined) payload.ref = raw.ref;
      if (typeof raw.code === 'string') payload.code = raw.code;
      if (isPlainObject(raw.modifiers)) {
        payload.modifiers = {
          ctrl: Boolean(raw.modifiers.ctrl),
          alt: Boolean(raw.modifiers.alt),
          shift: Boolean(raw.modifiers.shift),
          meta: Boolean(raw.modifiers.meta),
        };
      }
      return okPayload('press_key', payload);
    }

    case 'upload_file': {
      if (!isValidRef(raw.ref)) {
        return failPayload('upload_file requires a valid frame-scoped ref.');
      }
      const files = parseFileUploads(raw.files);
      return typeof files === 'string'
        ? failPayload(files)
        : okPayload('upload_file', { ref: raw.ref, files });
    }

    case 'navigate': {
      if (typeof raw.url !== 'string' || raw.url.trim().length === 0) {
        return failPayload('navigate requires a non-empty url string.');
      }
      const payload: ToolPayloadByName['navigate'] = { url: raw.url };
      if (
        raw.waitUntil === 'domcontentloaded' ||
        raw.waitUntil === 'complete'
      ) {
        payload.waitUntil = raw.waitUntil;
      }
      return okPayload('navigate', payload);
    }

    case 'manage_tabs': {
      const action = raw.action;
      if (
        action !== 'create' &&
        action !== 'activate' &&
        action !== 'close' &&
        action !== 'list'
      ) {
        return failPayload(
          'manage_tabs requires action "create" | "activate" | "close" | "list".',
        );
      }
      if (raw.tabId !== undefined && !isValidTabId(raw.tabId)) {
        return failPayload('manage_tabs tabId must be a non-negative integer.');
      }
      if (
        (action === 'activate' || action === 'close') &&
        !isValidTabId(raw.tabId)
      ) {
        return failPayload(`manage_tabs "${action}" requires a valid tabId.`);
      }
      const payload: ManageTabsParams = { action };
      if (isValidTabId(raw.tabId)) payload.tabId = raw.tabId;
      if (typeof raw.url === 'string') payload.url = raw.url;
      if (typeof raw.active === 'boolean') payload.active = raw.active;
      return okPayload('manage_tabs', payload);
    }
  }
}

export function toActuatorCommand(
  call: Extract<ParsedToolCall, { tool: DomActuateToolName }>,
): ActuatorCommand {
  switch (call.tool) {
    case 'scroll':
      return { kind: 'scroll', ...call.payload };
    case 'click':
      return { kind: 'click', ...call.payload };
    case 'type_text':
      return { kind: 'type_text', ...call.payload };
    case 'select_option':
      return { kind: 'select_option', ...call.payload };
    case 'press_key':
      return { kind: 'press_key', ...call.payload };
    case 'upload_file':
      return { kind: 'upload_file', ...call.payload };
  }
}
