export interface BoundingRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type SensitiveRectReason =
  | 'password_field'
  | 'hidden_field'
  | 'file_field'
  | 'otp_field'
  | 'payment_field'
  | 'secret_field'
  | 'luhn_card_number'
  | 'secret_value';

export interface SensitiveRect extends BoundingRect {
  readonly reason: SensitiveRectReason;
  readonly ref?: string;
}

export interface SnapshotElement {
  readonly ref?: string;
  readonly tagName?: string;
  readonly role?: string;
  readonly type?: string;
  readonly inputType?: string;
  readonly autocomplete?: string;
  readonly name?: string;
  readonly id?: string;
  readonly label?: string;
  readonly ariaLabel?: string;
  readonly accessibleName?: string;
  readonly placeholder?: string;
  readonly value?: string;
  readonly text?: string;
  readonly textContent?: string;
  readonly href?: string;
  readonly src?: string;
  readonly formAction?: string;
  readonly rect?: BoundingRect;
  readonly bounds?: BoundingRect;
  readonly children?: readonly SnapshotElement[];
  readonly [key: string]: unknown;
}

export interface RedactSnapshotResult<T> {
  readonly redacted: T;
  readonly sensitiveRects: readonly SensitiveRect[];
  readonly redactionCount: number;
}

const SECRET_FIELD_TOKENS = new Set([
  'password',
  'passwd',
  'passphrase',
  'passcode',
  'pwd',
  'pin',
  'secret',
  'token',
  'apikey',
  'auth',
  'authorization',
  'otp',
  'totp',
  'mfa',
  'cvv',
  'cvc',
  'csc',
  'cardnumber',
  'creditcard',
  'ssn',
  'iban',
  'bearer',
  'jwt',
  'credential',
  'credentials',
  'privatekey',
  'secretkey',
  'accesskey',
  'sessionid',
  'sid',
]);

const SECRET_COMPOUND_RE =
  /(?:api[_-]?key|secret[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?id|card[_-]?number|credit[_-]?card|security[_-]?code|verification[_-]?code|one[_-]?time[_-]?code|social[_-]?security|routing[_-]?number)/i;

const SENSITIVE_QUERY_PARAMS = new Set([
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'auth_token',
  'key',
  'api_key',
  'apikey',
  'secret',
  'client_secret',
  'auth',
  'authorization',
  'code',
  'password',
  'passwd',
  'pass',
  'pwd',
  'session',
  'session_id',
  'sid',
  'sig',
  'signature',
  'x-amz-signature',
  'x-amz-security-token',
  'x-amz-credential',
  'x-goog-signature',
  'credential',
  'jwt',
  'bearer',
  'otp',
  'pin',
  'ssn',
  'private_key',
]);

const LUHN_CANDIDATE_RE = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;

const INLINE_URL_RE = /\bhttps?:\/\/[^\s"'<>`]+/gi;

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*\b/gi,
];

function tokenizeIdentifier(raw: string): string[] {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

export function isSecretFieldName(name: string | undefined): boolean {
  if (!name) {
    return false;
  }
  if (SECRET_COMPOUND_RE.test(name)) {
    return true;
  }
  const tokens = tokenizeIdentifier(name);
  return tokens.some((token) => SECRET_FIELD_TOKENS.has(token));
}

export function isSensitiveQueryParam(paramName: string): boolean {
  const lower = paramName.trim().toLowerCase();
  if (SENSITIVE_QUERY_PARAMS.has(lower)) {
    return true;
  }
  const normalized = lower.replace(/[^a-z0-9]+/g, '_');
  if (SENSITIVE_QUERY_PARAMS.has(normalized)) {
    return true;
  }
  return isSecretFieldName(paramName);
}

export function isLuhnValid(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) {
    return false;
  }
  if (/^0+$/.test(digits)) {
    return false;
  }
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = digits.charCodeAt(i) - 48;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) {
        digit -= 9;
      }
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function redactSearchParamsString(rawParams: string): string {
  const params = new URLSearchParams(rawParams);
  let changed = false;
  for (const key of [...params.keys()]) {
    if (isSensitiveQueryParam(key)) {
      params.set(key, 'REDACTED');
      changed = true;
    }
  }
  return changed ? params.toString() : rawParams;
}

function redactFragment(hash: string): string {
  if (!hash.startsWith('#')) {
    return hash;
  }
  const body = hash.slice(1);
  if (!body) {
    return '';
  }
  const qIdx = body.indexOf('?');
  if (qIdx !== -1) {
    const routePart = body.slice(0, qIdx);
    const queryPart = body.slice(qIdx + 1);
    const redactedQuery = redactSearchParamsString(queryPart);
    return `#${routePart}?${redactedQuery}`;
  }
  if (body.includes('=')) {
    return `#${redactSearchParamsString(body)}`;
  }
  return hash;
}

export function redactUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return rawUrl;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username !== '' || parsed.password !== '') {
      parsed.username = 'REDACTED';
      parsed.password = '';
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (isSensitiveQueryParam(key)) {
        parsed.searchParams.set(key, 'REDACTED');
      }
    }
    if (parsed.hash.startsWith('#')) {
      parsed.hash = redactFragment(parsed.hash);
    }
    return parsed.href;
  } catch {
    if (rawUrl.startsWith('/') && !rawUrl.startsWith('//')) {
      try {
        const parsedRel = new URL(rawUrl, 'https://relative.invalid');
        for (const key of [...parsedRel.searchParams.keys()]) {
          if (isSensitiveQueryParam(key)) {
            parsedRel.searchParams.set(key, 'REDACTED');
          }
        }
        if (parsedRel.hash.startsWith('#')) {
          parsedRel.hash = redactFragment(parsedRel.hash);
        }
        return `${parsedRel.pathname}${parsedRel.search}${parsedRel.hash}`;
      } catch {
        return '[REDACTED:URL]';
      }
    }
    return '[REDACTED:URL]';
  }
}

export function redactText(text: string): string {
  if (typeof text !== 'string' || text.length === 0) {
    return text;
  }

  let result = text.replace(PRIVATE_KEY_BLOCK_RE, '[REDACTED:PRIVATE_KEY]');

  result = result.replace(INLINE_URL_RE, (matchedUrl) => {
    const trailingMatch = /[),.;:!?]+$/.exec(matchedUrl);
    const trailing = trailingMatch ? trailingMatch[0] : '';
    const cleanUrl = trailing
      ? matchedUrl.slice(0, matchedUrl.length - trailing.length)
      : matchedUrl;
    return `${redactUrl(cleanUrl)}${trailing}`;
  });

  for (const pattern of SECRET_TOKEN_PATTERNS) {
    result = result.replace(pattern, '[REDACTED:SECRET]');
  }

  result = result.replace(LUHN_CANDIDATE_RE, (candidate) => {
    const digits = candidate.replace(/[ -]/g, '');
    return isLuhnValid(digits) ? '[REDACTED:CARD]' : candidate;
  });

  return result;
}

function classifySensitiveElement(
  el: SnapshotElement,
): SensitiveRectReason | null {
  const inputType = (el.inputType ?? el.type ?? '').toLowerCase();
  const autocomplete = (el.autocomplete ?? '').toLowerCase();

  if (inputType === 'password' || autocomplete.endsWith('-password')) {
    return 'password_field';
  }
  if (inputType === 'hidden') {
    return 'hidden_field';
  }
  if (inputType === 'file') {
    return 'file_field';
  }
  if (autocomplete === 'one-time-code') {
    return 'otp_field';
  }
  if (autocomplete.startsWith('cc-')) {
    return 'payment_field';
  }

  const candidateNames = [
    el.name,
    el.id,
    el.label,
    el.ariaLabel,
    el.accessibleName,
    el.placeholder,
  ];
  for (const name of candidateNames) {
    if (typeof name === 'string' && isSecretFieldName(name)) {
      return 'secret_field';
    }
  }

  return null;
}

function extractValidRect(el: SnapshotElement): BoundingRect | null {
  const candidate = el.rect ?? el.bounds;
  if (
    candidate &&
    typeof candidate.x === 'number' &&
    typeof candidate.y === 'number' &&
    typeof candidate.width === 'number' &&
    typeof candidate.height === 'number' &&
    Number.isFinite(candidate.x) &&
    Number.isFinite(candidate.y) &&
    candidate.width > 0 &&
    candidate.height > 0
  ) {
    return {
      x: candidate.x,
      y: candidate.y,
      width: candidate.width,
      height: candidate.height,
    };
  }
  return null;
}

const INLINE_SECRET_ASSIGNMENT_RE =
  /\b(password|passwd|passphrase|passcode|pin|secret|token|otp|totp|cvv|cvc|csc|api[_ -]?key|code)\s*(?:is|:|=)\s*([^\s,;]+)/gi;

function scrubSensitiveMetadataText(
  raw: string,
  capturedSecrets: readonly string[],
): string {
  let scrubbed = raw;
  for (const secret of capturedSecrets) {
    if (secret.length > 0 && scrubbed.includes(secret)) {
      scrubbed = scrubbed.replaceAll(secret, '[REDACTED]');
    }
  }
  scrubbed = scrubbed.replace(INLINE_SECRET_ASSIGNMENT_RE, '$1: [REDACTED]');
  return redactText(scrubbed);
}

function redactSnapshotElement(
  el: SnapshotElement,
  rects: SensitiveRect[],
): { element: SnapshotElement; count: number } {
  let count = 0;
  const fieldReason = classifySensitiveElement(el);
  const copy: Record<string, unknown> = { ...el };
  const capturedSecrets: string[] = [];

  if (fieldReason) {
    for (const valKey of ['value', 'text', 'textContent', 'defaultValue']) {
      const rawVal = copy[valKey];
      if (typeof rawVal === 'string' && rawVal !== '') {
        capturedSecrets.push(rawVal);
        copy[valKey] = '[REDACTED]';
        count += 1;
      }
    }
  }

  let sawLuhnOrSecretText = false;
  for (const textKey of [
    'value',
    'text',
    'textContent',
    'accessibleName',
    'ariaLabel',
    'label',
    'placeholder',
    'title',
  ]) {
    const raw = copy[textKey];
    if (typeof raw === 'string' && raw !== '[REDACTED]') {
      const scrubbed = fieldReason
        ? scrubSensitiveMetadataText(raw, capturedSecrets)
        : redactText(raw);
      if (scrubbed !== raw) {
        copy[textKey] = scrubbed;
        count += 1;
        sawLuhnOrSecretText = true;
      }
    }
  }

  for (const urlKey of ['href', 'src', 'formAction', 'url']) {
    const raw = copy[urlKey];
    if (typeof raw === 'string') {
      const scrubbed = redactUrl(raw);
      if (scrubbed !== raw) {
        copy[urlKey] = scrubbed;
        count += 1;
      }
    }
  }

  const rect = extractValidRect(el);
  if (rect) {
    if (fieldReason) {
      rects.push({ ...rect, reason: fieldReason, ref: el.ref });
    } else if (sawLuhnOrSecretText) {
      const textBlob = [el.value, el.text, el.textContent, el.accessibleName]
        .filter((v): v is string => typeof v === 'string')
        .join(' ');
      const hadLuhn = redactText(textBlob).includes('[REDACTED:CARD]');
      rects.push({
        ...rect,
        reason: hadLuhn ? 'luhn_card_number' : 'secret_value',
        ref: el.ref,
      });
    }
  }

  if (Array.isArray(el.children)) {
    const nextChildren: SnapshotElement[] = [];
    for (const child of el.children) {
      const res = redactSnapshotElement(child, rects);
      nextChildren.push(res.element);
      count += res.count;
    }
    copy.children = nextChildren;
  }

  return { element: copy as SnapshotElement, count };
}

export function redactSnapshot(
  snapshot: SnapshotElement,
): RedactSnapshotResult<SnapshotElement>;
export function redactSnapshot(
  snapshot: readonly SnapshotElement[],
): RedactSnapshotResult<SnapshotElement[]>;
export function redactSnapshot(
  snapshot: SnapshotElement | readonly SnapshotElement[],
): RedactSnapshotResult<SnapshotElement | SnapshotElement[]> {
  const sensitiveRects: SensitiveRect[] = [];
  if (Array.isArray(snapshot)) {
    let redactionCount = 0;
    const redacted = snapshot.map((item) => {
      const res = redactSnapshotElement(item, sensitiveRects);
      redactionCount += res.count;
      return res.element;
    });
    return { redacted, sensitiveRects, redactionCount };
  }
  const res = redactSnapshotElement(
    snapshot as SnapshotElement,
    sensitiveRects,
  );
  return {
    redacted: res.element,
    sensitiveRects,
    redactionCount: res.count,
  };
}

const URL_KEY_NAMES = new Set([
  'url',
  'href',
  'src',
  'formaction',
  'targeturl',
  'pageurl',
  'frameurl',
]);

const SENSITIVE_OBJECT_ID_KEYS = new Set([
  'name',
  'nameattr',
  'id',
  'idattr',
  'field',
  'fieldname',
  'key',
  'label',
  'arialabel',
  'accessiblename',
  'placeholder',
  'title',
  'param',
  'paramname',
]);

const SENSITIVE_SIBLING_VALUE_KEYS = new Set([
  'value',
  'readback',
  'readbackvalue',
  'readbacktext',
  'defaultvalue',
  'text',
  'textcontent',
  'inputvalue',
  'previousvalue',
  'newvalue',
  'typedtext',
  'secretvalue',
  'content',
  'data',
  'outlinediff',
  'beforename',
  'aftername',
  'beforevalue',
  'aftervalue',
  'accessiblename',
  'arialabel',
  'title',
  'placeholder',
]);

function hasSensitiveObjectContext(obj: Record<string, unknown>): boolean {
  const rawInputType = obj.inputType ?? obj.type;
  if (typeof rawInputType === 'string') {
    const lowerType = rawInputType.toLowerCase();
    if (
      lowerType === 'password' ||
      lowerType === 'hidden' ||
      lowerType === 'file'
    ) {
      return true;
    }
  }

  if (typeof obj.autocomplete === 'string') {
    const lowerAuto = obj.autocomplete.toLowerCase();
    if (
      lowerAuto === 'one-time-code' ||
      lowerAuto.endsWith('-password') ||
      lowerAuto.startsWith('cc-')
    ) {
      return true;
    }
  }

  for (const [k, v] of Object.entries(obj)) {
    if (
      typeof v === 'string' &&
      SENSITIVE_OBJECT_ID_KEYS.has(k.toLowerCase()) &&
      isSecretFieldName(v)
    ) {
      return true;
    }
  }

  return false;
}

function collectObjectCapturedSecrets(obj: Record<string, unknown>): string[] {
  const secrets: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (
      typeof v === 'string' &&
      v.length > 0 &&
      (k === 'value' ||
        k === 'readback' ||
        k === 'readbackValue' ||
        k === 'readbackText' ||
        k === 'defaultValue' ||
        k === 'beforeValue' ||
        k === 'afterValue' ||
        k === 'text' ||
        k === 'textContent')
    ) {
      secrets.push(v);
    }
  }
  return secrets;
}

function redactUnknownValue(
  value: unknown,
  keyHint?: string,
  ancestors: WeakSet<object> = new WeakSet(),
  forceRedact = false,
): unknown {
  if (typeof value === 'string') {
    if (forceRedact || (keyHint && isSecretFieldName(keyHint))) {
      return '[REDACTED]';
    }
    if (
      (keyHint && URL_KEY_NAMES.has(keyHint.toLowerCase())) ||
      /^https?:\/\//i.test(value)
    ) {
      return redactText(redactUrl(value));
    }
    return redactText(value);
  }

  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (ancestors.has(value)) {
    return '[Circular]';
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) =>
        redactUnknownValue(item, undefined, ancestors, forceRedact),
      );
    }

    if (keyHint && isSecretFieldName(keyHint)) {
      return '[REDACTED]';
    }

    const record = value as Record<string, unknown>;
    const sensitiveCtx = forceRedact || hasSensitiveObjectContext(record);
    const capturedSecrets = sensitiveCtx
      ? collectObjectCapturedSecrets(record)
      : [];

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      const lowerKey = k.toLowerCase();
      const isSiblingValueKey = SENSITIVE_SIBLING_VALUE_KEYS.has(lowerKey);
      if (sensitiveCtx && isSiblingValueKey) {
        if (typeof v === 'string') {
          if (
            lowerKey === 'accessiblename' ||
            lowerKey === 'arialabel' ||
            lowerKey === 'title' ||
            lowerKey === 'placeholder'
          ) {
            out[k] = scrubSensitiveMetadataText(v, capturedSecrets);
          } else {
            out[k] = '[REDACTED]';
          }
          continue;
        }
        out[k] = redactUnknownValue(v, k, ancestors, true);
        continue;
      }
      out[k] = redactUnknownValue(v, k, ancestors, forceRedact);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

export function redactReceipt<T>(receipt: T): T {
  return redactUnknownValue(receipt) as T;
}

export function redactLogPayload<T>(payload: T): T {
  return redactUnknownValue(payload) as T;
}
