import { isPlainObject } from '../shared/guards';
import {
  classifySensitiveAttributes,
  collectObjectCapturedSecrets,
  hasSensitiveObjectContext,
  isLuhnValid,
  isSecretFieldName,
  isSensitiveQueryParam,
  METADATA_TEXT_KEYS,
  redactPrivateKeyBlocks,
  redactTokensAndCards,
  SENSITIVE_SIBLING_VALUE_KEYS,
  type SensitiveRectReason,
  scrubInlineSecretAssignments,
  URL_KEY_NAMES,
} from './secret-patterns';

export type { SensitiveRectReason };
export { isLuhnValid, isSecretFieldName, isSensitiveQueryParam };

export interface BoundingRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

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

const INLINE_URL_RE = /\bhttps?:\/\/[^\s"'<>`]+/gi;

function redactSearchParams(params: URLSearchParams): boolean {
  let changed = false;
  for (const key of [...params.keys()]) {
    if (isSensitiveQueryParam(key)) {
      params.set(key, 'REDACTED');
      changed = true;
    }
  }
  return changed;
}

function redactFragment(hash: string): string {
  if (!hash.startsWith('#')) return hash;
  const body = hash.slice(1);
  if (!body) return '';
  const qIdx = body.indexOf('?');
  if (qIdx !== -1) {
    const params = new URLSearchParams(body.slice(qIdx + 1));
    redactSearchParams(params);
    return `#${body.slice(0, qIdx)}?${params.toString()}`;
  }
  if (body.includes('=')) {
    const params = new URLSearchParams(body);
    return redactSearchParams(params) ? `#${params.toString()}` : hash;
  }
  return hash;
}

function redactParsedUrlParts(parsed: URL): void {
  redactSearchParams(parsed.searchParams);
  if (parsed.hash.startsWith('#')) {
    parsed.hash = redactFragment(parsed.hash);
  }
}

export function redactUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username !== '' || parsed.password !== '') {
      parsed.username = 'REDACTED';
      parsed.password = '';
    }
    redactParsedUrlParts(parsed);
    return parsed.href;
  } catch {
    if (rawUrl.startsWith('/') && !rawUrl.startsWith('//')) {
      try {
        const parsedRel = new URL(rawUrl, 'https://relative.invalid');
        redactParsedUrlParts(parsedRel);
        return `${parsedRel.pathname}${parsedRel.search}${parsedRel.hash}`;
      } catch {
        return '[REDACTED:URL]';
      }
    }
    return '[REDACTED:URL]';
  }
}

export function redactText(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return text;
  const withoutKeys = redactPrivateKeyBlocks(text);
  const withCleanUrls = withoutKeys.replace(INLINE_URL_RE, (matchedUrl) => {
    const trailingMatch = /[),.;:!?]+$/.exec(matchedUrl);
    const trailing = trailingMatch ? trailingMatch[0] : '';
    const cleanUrl = trailing
      ? matchedUrl.slice(0, matchedUrl.length - trailing.length)
      : matchedUrl;
    return `${redactUrl(cleanUrl)}${trailing}`;
  });
  return redactTokensAndCards(withCleanUrls);
}

function extractValidRect(el: SnapshotElement): BoundingRect | null {
  const c = el.rect ?? el.bounds;
  if (
    c &&
    Number.isFinite(c.x) &&
    Number.isFinite(c.y) &&
    typeof c.width === 'number' &&
    typeof c.height === 'number' &&
    c.width > 0 &&
    c.height > 0
  ) {
    return { x: c.x, y: c.y, width: c.width, height: c.height };
  }
  return null;
}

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
  return redactText(scrubInlineSecretAssignments(scrubbed));
}

function redactSnapshotElement(
  el: SnapshotElement,
  rects: SensitiveRect[],
): { element: SnapshotElement; count: number } {
  let count = 0;
  const fieldReason = classifySensitiveAttributes(el);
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

  if (typeof value === 'number' || typeof value === 'bigint') {
    const lowerKey = keyHint?.toLowerCase();
    if (
      (keyHint && isSecretFieldName(keyHint)) ||
      (forceRedact && lowerKey && SENSITIVE_SIBLING_VALUE_KEYS.has(lowerKey))
    ) {
      return '[REDACTED]';
    }
    return value;
  }

  if (!isPlainObject(value) && !Array.isArray(value)) return value;
  if (ancestors.has(value)) return '[Circular]';

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) =>
        redactUnknownValue(item, undefined, ancestors, forceRedact),
      );
    }
    if (keyHint && isSecretFieldName(keyHint)) return '[REDACTED]';

    const sensitiveCtx = forceRedact || hasSensitiveObjectContext(value);
    const capturedSecrets = sensitiveCtx
      ? collectObjectCapturedSecrets(value)
      : [];

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const lowerKey = k.toLowerCase();
      if (sensitiveCtx && SENSITIVE_SIBLING_VALUE_KEYS.has(lowerKey)) {
        if (typeof v === 'string') {
          out[k] = METADATA_TEXT_KEYS.has(lowerKey)
            ? scrubSensitiveMetadataText(v, capturedSecrets)
            : '[REDACTED]';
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
