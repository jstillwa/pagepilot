import {
  type AgentMode,
  COMPILED_TOOLS,
  type CompiledToolName,
  MUTATING_TOOLS,
  READ_ONLY_TOOLS,
} from '../driver/types';
import type { LlmToolDefinition } from '../llm/types';

export interface CompiledToolDefinition extends LlmToolDefinition {
  readonly name: CompiledToolName;
  readonly mode: AgentMode;
  readonly mutating: boolean;
}

const FRAME_REF_RE = /^f\d+_e\d+$/;
const MAX_UPLOAD_FILES = 20;

const READ_ONLY_SET: ReadonlySet<string> = new Set(READ_ONLY_TOOLS);
const MUTATING_SET: ReadonlySet<string> = new Set(MUTATING_TOOLS);
const COMPILED_SET: ReadonlySet<string> = new Set(COMPILED_TOOLS);

const TOOL_DEFINITIONS: readonly CompiledToolDefinition[] = [
  {
    name: 'read_page',
    mode: 'read',
    mutating: false,
    description:
      'Extract a structured ARIA/DOM snapshot of interactive elements, forms, scroll containers, and dialogs from the active attached tab.',
    parameters: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Attached tab ID to read. Defaults to the active tab.',
        },
        maxElements: {
          type: 'integer',
          description: 'Maximum interactive elements per frame (default 500).',
        },
        includeHidden: {
          type: 'boolean',
          description: 'Whether to include hidden elements (default false).',
        },
      },
    },
  },
  {
    name: 'scroll',
    mode: 'read',
    mutating: false,
    description:
      'Scroll the page or a specific scrollable container element in the active attached tab.',
    parameters: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Attached tab ID. Defaults to the active tab.',
        },
        ref: {
          type: 'string',
          description:
            'Optional frame-scoped element ref (e.g. "f0_e5") of a scroll container.',
        },
        direction: {
          type: 'string',
          enum: ['up', 'down', 'left', 'right'],
          description: 'Scroll direction.',
        },
        amount: {
          type: 'number',
          description: 'Pixels to scroll in the specified direction.',
        },
        deltaX: {
          type: 'number',
          description: 'Horizontal pixel delta.',
        },
        deltaY: {
          type: 'number',
          description: 'Vertical pixel delta.',
        },
      },
    },
  },
  {
    name: 'capture_view',
    mode: 'read',
    mutating: false,
    description:
      'Capture a redaction-masked viewport screenshot of the active attached tab for visual inspection.',
    parameters: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Attached tab ID. Defaults to the active tab.',
        },
        maxDimension: {
          type: 'integer',
          description: 'Max long-edge pixels (default 1280).',
        },
        format: {
          type: 'string',
          enum: ['png', 'jpeg'],
          description: 'Image format (default "png").',
        },
        quality: {
          type: 'number',
          description: 'JPEG quality (0-1).',
        },
      },
    },
  },
  {
    name: 'ask_user',
    mode: 'read',
    mutating: false,
    description:
      'Pause and ask the user for clarification, confirmation, or manual takeover when blocked or uncertain.',
    parameters: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Clear question or instruction for the user.',
        },
        reason: {
          type: 'string',
          description: 'Brief context explaining why user input is needed.',
        },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'click',
    mode: 'act',
    mutating: true,
    description:
      'Click an interactive element identified by its frame-scoped ref (e.g. "f0_e12"). Requires Act mode.',
    parameters: {
      type: 'object',
      properties: {
        ref: {
          type: 'string',
          description: 'Frame-scoped element ref (e.g. "f0_e12").',
        },
        tabId: {
          type: 'integer',
          description: 'Attached tab ID. Defaults to the active tab.',
        },
        button: {
          type: 'string',
          enum: ['left', 'right', 'middle'],
          description: 'Mouse button (default "left").',
        },
        clickCount: {
          type: 'integer',
          enum: [1, 2],
          description: '1 for single click, 2 for double click.',
        },
      },
      required: ['ref'],
    },
  },
  {
    name: 'type_text',
    mode: 'act',
    mutating: true,
    description:
      'Type text into an input, textarea, or contenteditable element identified by its ref. Requires Act mode.',
    parameters: {
      type: 'object',
      properties: {
        ref: {
          type: 'string',
          description: 'Frame-scoped element ref (e.g. "f0_e4").',
        },
        text: {
          type: 'string',
          description: 'Text to type into the target element.',
        },
        tabId: {
          type: 'integer',
          description: 'Attached tab ID. Defaults to the active tab.',
        },
        clear: {
          type: 'boolean',
          description: 'Clear existing value before typing (default true).',
        },
        pressEnter: {
          type: 'boolean',
          description: 'Press Enter after typing (default false).',
        },
      },
      required: ['ref', 'text'],
    },
  },
  {
    name: 'select_option',
    mode: 'act',
    mutating: true,
    description:
      'Select one or more options in a <select> element by value or visible label. Requires Act mode.',
    parameters: {
      type: 'object',
      properties: {
        ref: {
          type: 'string',
          description: 'Frame-scoped element ref of the <select> element.',
        },
        tabId: {
          type: 'integer',
          description: 'Attached tab ID. Defaults to the active tab.',
        },
        value: {
          type: 'string',
          description: 'Option value attribute to select.',
        },
        label: {
          type: 'string',
          description: 'Visible option label/text to select.',
        },
        values: {
          type: 'array',
          items: { type: 'string' },
          description: 'Multiple option values for multi-select elements.',
        },
      },
      required: ['ref'],
    },
  },
  {
    name: 'press_key',
    mode: 'act',
    mutating: true,
    description:
      'Dispatch a keyboard key press on the focused element or a specified ref. Requires Act mode.',
    parameters: {
      type: 'object',
      properties: {
        key: {
          type: 'string',
          description: 'Key name (e.g. "Enter", "Escape", "Tab", "ArrowDown").',
        },
        tabId: {
          type: 'integer',
          description: 'Attached tab ID. Defaults to the active tab.',
        },
        ref: {
          type: 'string',
          description: 'Optional frame-scoped element ref to focus first.',
        },
        code: {
          type: 'string',
          description: 'Optional KeyboardEvent.code value.',
        },
        modifiers: {
          type: 'object',
          properties: {
            ctrl: { type: 'boolean' },
            alt: { type: 'boolean' },
            shift: { type: 'boolean' },
            meta: { type: 'boolean' },
          },
          description: 'Optional modifier keys.',
        },
      },
      required: ['key'],
    },
  },
  {
    name: 'upload_file',
    mode: 'act',
    mutating: true,
    description:
      'Attach user-provided file payloads to an <input type="file"> element. Requires Act mode and explicit user confirmation.',
    parameters: {
      type: 'object',
      properties: {
        ref: {
          type: 'string',
          description: 'Frame-scoped element ref of the <input type="file">.',
        },
        tabId: {
          type: 'integer',
          description: 'Attached tab ID. Defaults to the active tab.',
        },
        files: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              mimeType: { type: 'string' },
              bytesBase64: { type: 'string' },
              chunksBase64: {
                type: 'array',
                items: { type: 'string' },
              },
            },
            required: ['name', 'mimeType'],
          },
          description: 'User-provided files to attach.',
        },
      },
      required: ['ref', 'files'],
    },
  },
  {
    name: 'navigate',
    mode: 'act',
    mutating: true,
    description:
      'Navigate an attached tab to an http(s) URL allowed by domain policy. Requires Act mode.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Destination http:// or https:// URL.',
        },
        tabId: {
          type: 'integer',
          description: 'Attached tab ID. Defaults to the active tab.',
        },
        waitUntil: {
          type: 'string',
          enum: ['complete', 'domcontentloaded'],
          description:
            'Load completion event to wait for (default "complete").',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'manage_tabs',
    mode: 'act',
    mutating: true,
    description:
      'Create, activate, close, or list explicitly attached agent session tabs. Requires Act mode.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'activate', 'close', 'list'],
          description: 'Tab operation to execute.',
        },
        tabId: {
          type: 'integer',
          description: 'Attached tab ID for activate or close actions.',
        },
        url: {
          type: 'string',
          description: 'Initial URL for create action.',
        },
        active: {
          type: 'boolean',
          description: 'Whether a newly created tab becomes active.',
        },
      },
      required: ['action'],
    },
  },
];

export const COMPILED_TOOL_REGISTRY: Readonly<
  Record<CompiledToolName, CompiledToolDefinition>
> = Object.freeze(
  Object.fromEntries(
    TOOL_DEFINITIONS.map((def) => [def.name, Object.freeze(def)]),
  ) as Record<CompiledToolName, CompiledToolDefinition>,
);

export function isCompiledToolName(name: string): name is CompiledToolName {
  return COMPILED_SET.has(name);
}

export function isMutatingToolName(name: CompiledToolName): boolean {
  return MUTATING_SET.has(name);
}

export function isToolAllowedInMode(
  name: string,
  mode: AgentMode,
): name is CompiledToolName {
  if (!isCompiledToolName(name)) {
    return false;
  }
  if (mode === 'read') {
    return READ_ONLY_SET.has(name);
  }
  return true;
}

/**
 * Returns LLM tool definitions filtered strictly by agent mode (INV-002, INV-003).
 * In 'read' mode, all mutating, navigating, and tab-opening tools are omitted.
 */
export function getToolsForMode(mode: AgentMode): LlmToolDefinition[] {
  const allowed = mode === 'read' ? READ_ONLY_TOOLS : COMPILED_TOOLS;
  return allowed.map((name) => {
    const def = COMPILED_TOOL_REGISTRY[name];
    return {
      name: def.name,
      description: def.description,
      parameters: structuredClone(def.parameters),
    };
  });
}

export type ParsedToolValidation =
  | {
      readonly ok: true;
      readonly tool: CompiledToolName;
      readonly args: Record<string, unknown>;
      readonly tabId?: number;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'UNKNOWN_TOOL'
        | 'READ_MODE_FORBIDDEN'
        | 'INVALID_ARGUMENTS';
      readonly message: string;
    };

function isValidTabId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isValidRef(value: unknown): value is string {
  return typeof value === 'string' && FRAME_REF_RE.test(value);
}

export function parseAndValidateToolCall(
  toolName: string,
  rawArgs: string | Record<string, unknown>,
  mode: AgentMode,
): ParsedToolValidation {
  if (!isCompiledToolName(toolName)) {
    return {
      ok: false,
      code: 'UNKNOWN_TOOL',
      message: `Tool "${toolName}" is not in the compiled tool registry (INV-002).`,
    };
  }

  if (!isToolAllowedInMode(toolName, mode)) {
    return {
      ok: false,
      code: 'READ_MODE_FORBIDDEN',
      message: `Tool "${toolName}" is forbidden in "${mode}" mode (INV-003).`,
    };
  }

  let parsedArgs: Record<string, unknown>;
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (trimmed === '') {
      parsedArgs = {};
    } else {
      let decoded: unknown;
      try {
        decoded = JSON.parse(trimmed);
      } catch {
        return {
          ok: false,
          code: 'INVALID_ARGUMENTS',
          message: `Tool "${toolName}" arguments must be valid JSON.`,
        };
      }
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENTS',
          message: `Tool "${toolName}" arguments must be a JSON object.`,
        };
      }
      parsedArgs = decoded as Record<string, unknown>;
    }
  } else if (
    rawArgs &&
    typeof rawArgs === 'object' &&
    !Array.isArray(rawArgs)
  ) {
    parsedArgs = rawArgs;
  } else {
    return {
      ok: false,
      code: 'INVALID_ARGUMENTS',
      message: `Tool "${toolName}" arguments must be a JSON object.`,
    };
  }

  if (parsedArgs.tabId !== undefined && !isValidTabId(parsedArgs.tabId)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENTS',
      message: `Tool "${toolName}" tabId must be a non-negative integer.`,
    };
  }

  const tabId = isValidTabId(parsedArgs.tabId) ? parsedArgs.tabId : undefined;

  switch (toolName) {
    case 'read_page':
    case 'capture_view':
      return { ok: true, tool: toolName, args: parsedArgs, tabId };

    case 'scroll': {
      if (parsedArgs.ref !== undefined && !isValidRef(parsedArgs.ref)) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENTS',
          message: 'scroll.ref must match format "f{frameId}_e{n}".',
        };
      }
      return { ok: true, tool: toolName, args: parsedArgs, tabId };
    }

    case 'ask_user': {
      if (
        typeof parsedArgs.prompt !== 'string' ||
        parsedArgs.prompt.trim().length === 0
      ) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENTS',
          message: 'ask_user requires a non-empty prompt string.',
        };
      }
      return { ok: true, tool: toolName, args: parsedArgs, tabId };
    }

    case 'click': {
      if (!isValidRef(parsedArgs.ref)) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENTS',
          message: 'click requires a valid frame-scoped ref (f{frameId}_e{n}).',
        };
      }
      return { ok: true, tool: toolName, args: parsedArgs, tabId };
    }

    case 'type_text': {
      if (!isValidRef(parsedArgs.ref) || typeof parsedArgs.text !== 'string') {
        return {
          ok: false,
          code: 'INVALID_ARGUMENTS',
          message: 'type_text requires a valid ref and text string.',
        };
      }
      return { ok: true, tool: toolName, args: parsedArgs, tabId };
    }

    case 'select_option': {
      if (!isValidRef(parsedArgs.ref)) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENTS',
          message: 'select_option requires a valid frame-scoped ref.',
        };
      }
      const hasValue = typeof parsedArgs.value === 'string';
      const hasLabel = typeof parsedArgs.label === 'string';
      const hasValues =
        Array.isArray(parsedArgs.values) &&
        parsedArgs.values.length > 0 &&
        parsedArgs.values.every((v) => typeof v === 'string');
      if (!hasValue && !hasLabel && !hasValues) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENTS',
          message: 'select_option requires value, label, or values[].',
        };
      }
      return { ok: true, tool: toolName, args: parsedArgs, tabId };
    }

    case 'press_key': {
      if (typeof parsedArgs.key !== 'string' || parsedArgs.key.length === 0) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENTS',
          message: 'press_key requires a non-empty key string.',
        };
      }
      if (parsedArgs.ref !== undefined && !isValidRef(parsedArgs.ref)) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENTS',
          message: 'press_key.ref must match format "f{frameId}_e{n}".',
        };
      }
      return { ok: true, tool: toolName, args: parsedArgs, tabId };
    }

    case 'upload_file': {
      if (!isValidRef(parsedArgs.ref)) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENTS',
          message: 'upload_file requires a valid frame-scoped ref.',
        };
      }
      if (
        !Array.isArray(parsedArgs.files) ||
        parsedArgs.files.length === 0 ||
        parsedArgs.files.length > MAX_UPLOAD_FILES
      ) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENTS',
          message: `upload_file requires 1-${MAX_UPLOAD_FILES} file objects.`,
        };
      }
      for (const file of parsedArgs.files) {
        if (!file || typeof file !== 'object') {
          return {
            ok: false,
            code: 'INVALID_ARGUMENTS',
            message: 'upload_file entries must be objects.',
          };
        }
        const f = file as Record<string, unknown>;
        if (typeof f.name !== 'string' || f.name.length === 0) {
          return {
            ok: false,
            code: 'INVALID_ARGUMENTS',
            message: 'upload_file entries require a non-empty name.',
          };
        }
        if (typeof f.mimeType !== 'string') {
          return {
            ok: false,
            code: 'INVALID_ARGUMENTS',
            message: 'upload_file entries require a mimeType string.',
          };
        }
      }
      return { ok: true, tool: toolName, args: parsedArgs, tabId };
    }

    case 'navigate': {
      if (
        typeof parsedArgs.url !== 'string' ||
        parsedArgs.url.trim().length === 0
      ) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENTS',
          message: 'navigate requires a non-empty url string.',
        };
      }
      return { ok: true, tool: toolName, args: parsedArgs, tabId };
    }

    case 'manage_tabs': {
      const action = parsedArgs.action;
      if (
        action !== 'create' &&
        action !== 'activate' &&
        action !== 'close' &&
        action !== 'list'
      ) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENTS',
          message:
            'manage_tabs requires action "create" | "activate" | "close" | "list".',
        };
      }
      if (
        (action === 'activate' || action === 'close') &&
        tabId === undefined
      ) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENTS',
          message: `manage_tabs "${action}" requires a valid tabId.`,
        };
      }
      return { ok: true, tool: toolName, args: parsedArgs, tabId };
    }
  }
}
