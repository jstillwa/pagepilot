export type AgentMode = 'read' | 'act';

export const COMPILED_TOOLS = [
  'read_page',
  'click',
  'type_text',
  'select_option',
  'scroll',
  'press_key',
  'upload_file',
  'navigate',
  'manage_tabs',
  'capture_view',
  'ask_user',
] as const;

export type CompiledToolName = (typeof COMPILED_TOOLS)[number];

export const READ_ONLY_TOOLS: readonly CompiledToolName[] = [
  'read_page',
  'scroll',
  'capture_view',
  'ask_user',
] as const;

export const MUTATING_TOOLS: readonly CompiledToolName[] = [
  'click',
  'type_text',
  'select_option',
  'press_key',
  'upload_file',
  'navigate',
  'manage_tabs',
] as const;

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScrollMetrics {
  scrollTop: number;
  scrollLeft: number;
  scrollHeight: number;
  scrollWidth: number;
  clientHeight: number;
  clientWidth: number;
  canScrollUp: boolean;
  canScrollDown: boolean;
  canScrollLeft: boolean;
  canScrollRight: boolean;
}

export interface VirtualizationHints {
  rowCount?: number;
  colCount?: number;
  posInSet?: number;
  setSize?: number;
}

export interface SelectOptionInfo {
  value: string;
  label: string;
  selected: boolean;
  disabled: boolean;
}

export interface DistilledElement {
  ref: string;
  frameId: number;
  tag: string;
  role: string;
  name: string;
  value?: string;
  placeholder?: string;
  checked?: boolean | 'mixed';
  selected?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  required?: boolean;
  readonly?: boolean;
  inputType?: string;
  autocomplete?: string;
  href?: string;
  accept?: string;
  multiple?: boolean;
  contentEditable?: boolean;
  inShadowDom?: boolean;
  shadowMode?: 'open' | 'closed';
  cursorPointer?: boolean;
  rect: Rect;
  recordFingerprint: string;
  formAction?: string;
  formMethod?: string;
  options?: SelectOptionInfo[];
  scrollMetrics?: ScrollMetrics;
  virtualization?: VirtualizationHints;
  sensitive?: boolean;
  sensitiveReason?: string;
}

export interface AriaTreeNode {
  role: string;
  name?: string;
  ref?: string;
  text?: string;
  level?: number;
  value?: string;
  checked?: boolean | 'mixed';
  expanded?: boolean;
  disabled?: boolean;
  selected?: boolean;
  children?: AriaTreeNode[];
}

export interface FrameViewport {
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
  devicePixelRatio: number;
}

export interface FrameIframeRect {
  url: string;
  rect: Rect;
}

export interface FrameSnapshot {
  frameId: number;
  parentFrameId: number;
  url: string;
  title: string;
  origin: string;
  viewport: FrameViewport;
  elements: DistilledElement[];
  tree: AriaTreeNode;
  sensitiveRects: Rect[];
  iframeRects?: FrameIframeRect[];
  scrollContainers: Array<{ ref: string; metrics: ScrollMetrics }>;
  fileInputs: Array<{
    ref: string;
    name: string;
    accept?: string;
    multiple?: boolean;
  }>;
  skippedHiddenCount: number;
}

export interface SkippedFrameInfo {
  frameId: number;
  url?: string;
  reason:
    | 'tracking-size'
    | 'permission-denied'
    | 'restricted-scheme'
    | 'injection-failed';
  detail?: string;
}

export type DialogKind = 'alert' | 'confirm' | 'prompt';

export interface DialogEvent {
  kind: DialogKind;
  message: string;
  defaultValue?: string;
  returnValue: boolean | string | null;
  timestamp: number;
}

export interface PageSnapshot {
  tabId: number;
  url: string;
  title: string;
  timestamp: number;
  frames: FrameSnapshot[];
  elements: DistilledElement[];
  sensitiveRects: Rect[];
  skippedFrames: SkippedFrameInfo[];
  dialogEvents: DialogEvent[];
}

export interface FileUploadPayload {
  name: string;
  mimeType: string;
  bytesBase64?: string;
  chunksBase64?: string[];
}

export type ActuatorCommand =
  | {
      kind: 'click';
      ref: string;
      button?: 'left' | 'right' | 'middle';
      clickCount?: 1 | 2;
    }
  | {
      kind: 'type_text';
      ref: string;
      text: string;
      clear?: boolean;
      pressEnter?: boolean;
    }
  | {
      kind: 'select_option';
      ref: string;
      value?: string;
      label?: string;
      values?: string[];
    }
  | {
      kind: 'scroll';
      ref?: string;
      direction?: 'up' | 'down' | 'left' | 'right';
      deltaX?: number;
      deltaY?: number;
      amount?: number;
    }
  | {
      kind: 'press_key';
      key: string;
      ref?: string;
      code?: string;
      modifiers?: {
        ctrl?: boolean;
        alt?: boolean;
        shift?: boolean;
        meta?: boolean;
      };
    }
  | {
      kind: 'upload_file';
      ref: string;
      files: FileUploadPayload[];
    };

export interface OutlineDiff {
  tag: string;
  role: string;
  beforeName: string;
  afterName: string;
  beforeValue?: string;
  afterValue?: string;
  beforeDisabled?: boolean;
  afterDisabled?: boolean;
  beforeChecked?: boolean | 'mixed';
  afterChecked?: boolean | 'mixed';
  beforeExpanded?: boolean;
  afterExpanded?: boolean;
  domChanged: boolean;
  urlChanged: boolean;
}

export type ActionErrorCode =
  | 'REF_NOT_FOUND'
  | 'ELEMENT_NOT_VISIBLE'
  | 'ELEMENT_DISABLED'
  | 'UNSUPPORTED_TARGET'
  | 'EXECUTION_FAILED'
  | 'UPLOAD_TOO_LARGE';

export interface ActionReceipt {
  dispatched: boolean;
  effect: 'changed' | 'none';
  postcondition: 'met' | 'unmet';
  ref: string;
  action: ActuatorCommand['kind'];
  readbackValue?: string;
  readbackText?: string;
  scrollPosition?: { scrollTop: number; scrollLeft: number };
  outlineDiff?: OutlineDiff;
  errorCode?: ActionErrorCode;
  errorMessage?: string;
  dialogEvents?: DialogEvent[];
}

export interface ScreenshotOptions {
  maxDimension?: number;
  format?: 'png' | 'jpeg';
  quality?: number;
  sensitiveRects?: Rect[];
  devicePixelRatio?: number;
}

export interface ScreenshotResult {
  dataUrl: string;
  mimeType: 'image/png' | 'image/jpeg';
  originalWidth: number;
  originalHeight: number;
  width: number;
  height: number;
  scale: number;
  inverseScale: number;
  maskedRectCount: number;
}

export interface DriverTabInfo {
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
  incognito: boolean;
}

export interface NavigateParams {
  tabId: number;
  url: string;
  waitUntil?: 'complete' | 'domcontentloaded';
}

export interface ManageTabsParams {
  action: 'create' | 'activate' | 'close' | 'list';
  tabId?: number;
  url?: string;
  active?: boolean;
}

export interface ManageTabsResult {
  tabs?: DriverTabInfo[];
  tab?: DriverTabInfo;
  closedTabId?: number;
}

export interface ReadPageOptions {
  maxElements?: number;
  includeHidden?: boolean;
}

export interface BrowserDriver {
  readonly name: string;
  attachTab(tabId: number): Promise<void>;
  detachTab(tabId: number): Promise<void>;
  getAttachedTabs(): ReadonlySet<number>;
  readPage(tabId: number, options?: ReadPageOptions): Promise<PageSnapshot>;
  actuate(tabId: number, command: ActuatorCommand): Promise<ActionReceipt>;
  navigate(params: NavigateParams): Promise<{ url: string; title: string }>;
  manageTabs(params: ManageTabsParams): Promise<ManageTabsResult>;
  captureView(
    tabId: number,
    options?: ScreenshotOptions,
  ): Promise<ScreenshotResult>;
  readDialogEvents(tabId: number): Promise<DialogEvent[]>;
}

export type RpcErrorCode =
  | 'UNKNOWN_TOOL'
  | 'READ_MODE_FORBIDDEN'
  | 'INVALID_PAYLOAD'
  | 'RESTRICTED_SURFACE'
  | 'PERMISSION_DENIED'
  | 'TAB_NOT_ACTIVE'
  | 'UNAUTHORIZED_SENDER'
  | 'DRIVER_ERROR';

export interface RpcRequest {
  id: string;
  sessionId: string;
  mode?: AgentMode;
  tool: CompiledToolName;
  tabId?: number;
  payload: unknown;
}

export type RpcResponse<T = unknown> =
  | { id: string; ok: true; result: T }
  | { id: string; ok: false; error: { code: RpcErrorCode; message: string } };
