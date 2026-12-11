import {
  isCompiledToolName,
  isToolAllowedInMode,
  isValidTabId,
  type ParsedToolCall,
  parseToolPayload,
} from '../driver/tool-contract';
import {
  type AgentMode,
  COMPILED_TOOLS,
  type CompiledToolName,
  READ_ONLY_TOOLS,
} from '../driver/types';
import type { LlmToolDefinition } from '../llm/types';
import { isPlainObject } from '../shared/guards';

export { isCompiledToolName, isToolAllowedInMode };

interface CompiledToolDefinition extends LlmToolDefinition {
  readonly name: CompiledToolName;
}

const DEFAULT_TAB_ID_PARAM = {
  type: 'integer',
  description: 'Attached tab ID. Defaults to the active tab.',
} as const;

const prop = (type: string, description: string, extra?: object) => ({
  type,
  description,
  ...extra,
});

function defineTool(
  name: CompiledToolName,
  description: string,
  properties: Record<string, unknown>,
  required?: string[],
): CompiledToolDefinition {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties,
      ...(required ? { required } : {}),
    },
  };
}

const TOOL_DEFINITIONS: readonly CompiledToolDefinition[] = [
  defineTool(
    'read_page',
    'Extract a structured ARIA/DOM snapshot of interactive elements, forms, scroll containers, and dialogs from the active attached tab.',
    {
      tabId: prop(
        'integer',
        'Attached tab ID to read. Defaults to the active tab.',
      ),
      maxElements: prop(
        'integer',
        'Maximum interactive elements per frame (default 500).',
      ),
      includeHidden: prop(
        'boolean',
        'Whether to include hidden elements (default false).',
      ),
    },
  ),
  defineTool(
    'scroll',
    'Scroll the page or a specific scrollable container element in the active attached tab.',
    {
      tabId: DEFAULT_TAB_ID_PARAM,
      ref: prop(
        'string',
        'Optional frame-scoped element ref (e.g. "f0_e5") of a scroll container.',
      ),
      direction: prop('string', 'Scroll direction.', {
        enum: ['up', 'down', 'left', 'right'],
      }),
      amount: prop('number', 'Pixels to scroll in the specified direction.'),
      deltaX: prop('number', 'Horizontal pixel delta.'),
      deltaY: prop('number', 'Vertical pixel delta.'),
    },
  ),
  defineTool(
    'capture_view',
    'Capture a redaction-masked viewport screenshot of the active attached tab for visual inspection.',
    {
      tabId: DEFAULT_TAB_ID_PARAM,
      maxDimension: prop('integer', 'Max long-edge pixels (default 1280).'),
      format: prop('string', 'Image format (default "png").', {
        enum: ['png', 'jpeg'],
      }),
      quality: prop('number', 'JPEG quality (0-1).'),
    },
  ),
  defineTool(
    'ask_user',
    'Pause and ask the user for clarification, confirmation, or manual takeover when blocked or uncertain.',
    {
      prompt: prop('string', 'Clear question or instruction for the user.'),
      reason: prop(
        'string',
        'Brief context explaining why user input is needed.',
      ),
    },
    ['prompt'],
  ),
  defineTool(
    'click',
    'Click an interactive element identified by its frame-scoped ref (e.g. "f0_e12"). Requires Act mode.',
    {
      ref: prop('string', 'Frame-scoped element ref (e.g. "f0_e12").'),
      tabId: DEFAULT_TAB_ID_PARAM,
      button: prop('string', 'Mouse button (default "left").', {
        enum: ['left', 'right', 'middle'],
      }),
      clickCount: prop('integer', '1 for single click, 2 for double click.', {
        enum: [1, 2],
      }),
    },
    ['ref'],
  ),
  defineTool(
    'type_text',
    'Type text into an input, textarea, or contenteditable element identified by its ref. Requires Act mode.',
    {
      ref: prop('string', 'Frame-scoped element ref (e.g. "f0_e4").'),
      text: prop('string', 'Text to type into the target element.'),
      tabId: DEFAULT_TAB_ID_PARAM,
      clear: prop(
        'boolean',
        'Clear existing value before typing (default true).',
      ),
      pressEnter: prop('boolean', 'Press Enter after typing (default false).'),
    },
    ['ref', 'text'],
  ),
  defineTool(
    'select_option',
    'Select one or more options in a <select> element by value or visible label. Requires Act mode.',
    {
      ref: prop('string', 'Frame-scoped element ref of the <select> element.'),
      tabId: DEFAULT_TAB_ID_PARAM,
      value: prop('string', 'Option value attribute to select.'),
      label: prop('string', 'Visible option label/text to select.'),
      values: prop(
        'array',
        'Multiple option values for multi-select elements.',
        {
          items: { type: 'string' },
        },
      ),
    },
    ['ref'],
  ),
  defineTool(
    'press_key',
    'Dispatch a keyboard key press on the focused element or a specified ref. Requires Act mode.',
    {
      key: prop(
        'string',
        'Key name (e.g. "Enter", "Escape", "Tab", "ArrowDown").',
      ),
      tabId: DEFAULT_TAB_ID_PARAM,
      ref: prop('string', 'Optional frame-scoped element ref to focus first.'),
      code: prop('string', 'Optional KeyboardEvent.code value.'),
      modifiers: prop('object', 'Optional modifier keys.', {
        properties: {
          ctrl: { type: 'boolean' },
          alt: { type: 'boolean' },
          shift: { type: 'boolean' },
          meta: { type: 'boolean' },
        },
      }),
    },
    ['key'],
  ),
  defineTool(
    'upload_file',
    'Attach user-provided file payloads to an <input type="file"> element. Requires Act mode and explicit user confirmation.',
    {
      ref: prop(
        'string',
        'Frame-scoped element ref of the <input type="file">.',
      ),
      tabId: DEFAULT_TAB_ID_PARAM,
      files: prop('array', 'User-provided files to attach.', {
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            mimeType: { type: 'string' },
            bytesBase64: { type: 'string' },
            chunksBase64: { type: 'array', items: { type: 'string' } },
          },
          required: ['name', 'mimeType'],
        },
      }),
    },
    ['ref', 'files'],
  ),
  defineTool(
    'navigate',
    'Navigate an attached tab to an http(s) URL allowed by domain policy. Requires Act mode.',
    {
      url: prop('string', 'Destination http:// or https:// URL.'),
      tabId: DEFAULT_TAB_ID_PARAM,
      waitUntil: prop(
        'string',
        'Load completion event to wait for (default "complete").',
        { enum: ['complete', 'domcontentloaded'] },
      ),
    },
    ['url'],
  ),
  defineTool(
    'manage_tabs',
    'Create, activate, close, or list explicitly attached agent session tabs. Requires Act mode.',
    {
      action: prop('string', 'Tab operation to execute.', {
        enum: ['create', 'activate', 'close', 'list'],
      }),
      tabId: prop('integer', 'Attached tab ID for activate or close actions.'),
      url: prop('string', 'Initial URL for create action.'),
      active: prop('boolean', 'Whether a newly created tab becomes active.'),
    },
    ['action'],
  ),
];

const COMPILED_TOOL_REGISTRY: Readonly<
  Record<CompiledToolName, CompiledToolDefinition>
> = Object.freeze(
  Object.fromEntries(
    TOOL_DEFINITIONS.map((def) => [def.name, Object.freeze(def)]),
  ) as Record<CompiledToolName, CompiledToolDefinition>,
);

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
      readonly call: ParsedToolCall;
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

function invalidArgs(message: string): ParsedToolValidation {
  return { ok: false, code: 'INVALID_ARGUMENTS', message };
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
        return invalidArgs(`Tool "${toolName}" arguments must be valid JSON.`);
      }
      if (!isPlainObject(decoded)) {
        return invalidArgs(
          `Tool "${toolName}" arguments must be a JSON object.`,
        );
      }
      parsedArgs = decoded;
    }
  } else if (isPlainObject(rawArgs)) {
    parsedArgs = rawArgs;
  } else {
    return invalidArgs(`Tool "${toolName}" arguments must be a JSON object.`);
  }

  if (parsedArgs.tabId !== undefined && !isValidTabId(parsedArgs.tabId)) {
    return invalidArgs(
      `Tool "${toolName}" tabId must be a non-negative integer.`,
    );
  }

  const tabId = isValidTabId(parsedArgs.tabId) ? parsedArgs.tabId : undefined;
  const parsed = parseToolPayload(toolName, parsedArgs);
  if (!parsed.ok) {
    return invalidArgs(parsed.message);
  }

  return {
    ok: true,
    tool: parsed.call.tool,
    args: parsed.call.payload as Record<string, unknown>,
    call: parsed.call,
    tabId,
  };
}
