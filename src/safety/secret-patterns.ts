export type SensitiveRectReason =
  | 'password_field'
  | 'hidden_field'
  | 'file_field'
  | 'otp_field'
  | 'payment_field'
  | 'secret_field'
  | 'luhn_card_number'
  | 'secret_value';

export interface SensitiveElementAttributes {
  readonly type?: string;
  readonly inputType?: string;
  readonly autocomplete?: string;
  readonly name?: string;
  readonly id?: string;
  readonly label?: string;
  readonly ariaLabel?: string;
  readonly accessibleName?: string;
  readonly placeholder?: string;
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
  'x_amz_signature',
  'x_amz_security_token',
  'x_amz_credential',
  'x_goog_signature',
  'credential',
  'jwt',
  'bearer',
  'otp',
  'pin',
  'ssn',
  'private_key',
]);

export const SENSITIVE_OBJECT_ID_KEYS: ReadonlySet<string> = new Set([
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

export const SENSITIVE_SIBLING_VALUE_KEYS: ReadonlySet<string> = new Set([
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

export const LUHN_CANDIDATE_RE = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;

export const SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*(?![A-Za-z0-9._~+/=-])/gi,
];

export const DIALOG_SECRET_ASSIGNMENT_RE =
  /\b(password|passwd|passphrase|passcode|pin|secret|token|otp|totp|cvv|cvc|csc|api[_ -]?key|auth[_ -]?code|verification[_ -]?code|credential|recovery|seed|private[_ -]?key)\b\s*(?:is\b|:|=)[^\r\n]*/gi;

const INLINE_SECRET_ASSIGNMENT_RE =
  /\b(password|passwd|passphrase|passcode|pin|secret|token|otp|totp|cvv|cvc|csc|api[_ -]?key|auth[_ -]?code|verification[_ -]?code|credential|recovery|seed|private[_ -]?key|code)\b\s*(?:is\b|:|=)[^\r\n]*/gi;

const BEGIN_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const END_PRIVATE_KEY_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

function tokenizeIdentifier(raw: string): string[] {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

export function isSecretFieldName(name: string | undefined): boolean {
  if (!name) return false;
  if (SECRET_COMPOUND_RE.test(name)) return true;
  return tokenizeIdentifier(name).some((token) =>
    SECRET_FIELD_TOKENS.has(token),
  );
}

export function isSensitiveQueryParam(paramName: string): boolean {
  const normalized = paramName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_');
  return SENSITIVE_QUERY_PARAMS.has(normalized) || isSecretFieldName(paramName);
}

export function isLuhnValid(digits: string): boolean {
  const len = digits.length;
  if (len < 13 || len > 19) return false;
  let sum = 0;
  let hasNonZero = false;
  let shouldDouble = false;
  for (let i = len - 1; i >= 0; i -= 1) {
    const code = digits.charCodeAt(i);
    if (code < 48 || code > 57) return false;
    let digit = code - 48;
    if (digit !== 0) hasNonZero = true;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return hasNonZero && sum % 10 === 0;
}

export function redactPrivateKeyBlocks(text: string): string {
  if (!text.includes('-----BEGIN ')) return text;
  let cursor = 0;
  let out = '';
  while (true) {
    BEGIN_PRIVATE_KEY_RE.lastIndex = cursor;
    const beginMatch = BEGIN_PRIVATE_KEY_RE.exec(text);
    if (!beginMatch) break;
    END_PRIVATE_KEY_RE.lastIndex = beginMatch.index + beginMatch[0].length;
    const endMatch = END_PRIVATE_KEY_RE.exec(text);
    if (!endMatch) {
      out += text.slice(cursor, beginMatch.index);
      out += '[REDACTED:PRIVATE_KEY]';
      return out;
    }
    out += text.slice(cursor, beginMatch.index);
    out += '[REDACTED:PRIVATE_KEY]';
    cursor = endMatch.index + endMatch[0].length;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

export function redactTokensAndCards(text: string): string {
  let result = text;
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    result = result.replace(pattern, '[REDACTED:SECRET]');
  }
  return result.replace(LUHN_CANDIDATE_RE, (candidate) => {
    const digits = candidate.replace(/[ -]/g, '');
    return isLuhnValid(digits) ? '[REDACTED:CARD]' : candidate;
  });
}

export function scrubInlineSecretAssignments(text: string): string {
  return text.replace(INLINE_SECRET_ASSIGNMENT_RE, '$1: [REDACTED]');
}

export function scrubDialogSecretAssignments(text: string): string {
  return text.replace(DIALOG_SECRET_ASSIGNMENT_RE, '$1: [REDACTED]');
}

export const URL_KEY_NAMES: ReadonlySet<string> = new Set([
  'url',
  'href',
  'src',
  'formaction',
  'targeturl',
  'pageurl',
  'frameurl',
]);

export const CAPTURED_SECRET_KEYS: ReadonlySet<string> = new Set([
  'value',
  'readback',
  'readbackValue',
  'readbackText',
  'defaultValue',
  'beforeValue',
  'afterValue',
  'text',
  'textContent',
]);

export const METADATA_TEXT_KEYS: ReadonlySet<string> = new Set([
  'accessiblename',
  'arialabel',
  'title',
  'placeholder',
]);

export function hasSensitiveObjectContext(
  obj: Record<string, unknown>,
): boolean {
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
  return Object.entries(obj).some(
    ([k, v]) =>
      typeof v === 'string' &&
      SENSITIVE_OBJECT_ID_KEYS.has(k.toLowerCase()) &&
      isSecretFieldName(v),
  );
}

export function collectObjectCapturedSecrets(
  obj: Record<string, unknown>,
): string[] {
  const secrets: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string' && v.length > 0 && CAPTURED_SECRET_KEYS.has(k)) {
      secrets.push(v);
    }
  }
  return secrets;
}

export function classifySensitiveAttributes(
  attrs: SensitiveElementAttributes,
): SensitiveRectReason | null {
  const inputType = (attrs.inputType ?? attrs.type ?? '').toLowerCase();
  const autocomplete = (attrs.autocomplete ?? '').toLowerCase();

  if (inputType === 'password' || autocomplete.endsWith('-password')) {
    return 'password_field';
  }
  if (inputType === 'hidden') return 'hidden_field';
  if (inputType === 'file') return 'file_field';
  if (autocomplete === 'one-time-code') return 'otp_field';
  if (autocomplete.startsWith('cc-')) return 'payment_field';

  const candidateNames = [
    attrs.name,
    attrs.id,
    attrs.label,
    attrs.ariaLabel,
    attrs.accessibleName,
    attrs.placeholder,
  ];
  for (const name of candidateNames) {
    if (typeof name === 'string' && isSecretFieldName(name)) {
      return 'secret_field';
    }
  }
  return null;
}
