import { canonicalizeUrl } from './domain-policy';

export type ActionKind =
  | 'read_page'
  | 'capture_view'
  | 'scroll'
  | 'click'
  | 'type_text'
  | 'select_option'
  | 'press_key'
  | 'upload_file'
  | 'navigate'
  | 'manage_tabs'
  | 'ask_user';

export type ActionDecisionLevel = 'allow' | 'confirm' | 'takeover';

export type ActionRiskReason =
  | 'READ_ONLY'
  | 'BENIGN_INTERACTION'
  | 'PAYMENT_OR_CHECKOUT'
  | 'AUTH_OR_CREDENTIAL'
  | 'CAPTCHA_CHALLENGE'
  | 'FILE_SYSTEM_PICKER'
  | 'DESTRUCTIVE_ACTION'
  | 'PUBLISH_OR_SUBMIT'
  | 'OAUTH_OR_CONSENT'
  | 'FILE_UPLOAD'
  | 'CROSS_ORIGIN_NAVIGATION';

export interface LiveTargetMetadata {
  readonly ref?: string;
  readonly tagName?: string;
  readonly role?: string;
  readonly inputType?: string;
  readonly autocomplete?: string;
  readonly accessibleName?: string;
  readonly ariaLabel?: string;
  readonly textContent?: string;
  readonly placeholder?: string;
  readonly title?: string;
  readonly nameAttr?: string;
  readonly idAttr?: string;
  readonly className?: string;
  readonly formAction?: string;
  readonly formMethod?: string;
  readonly isSubmitControl?: boolean;
  readonly hasPasswordInput?: boolean;
  readonly hasPaymentInput?: boolean;
  readonly isFileSystemPicker?: boolean;
  readonly pageUrl?: string;
  readonly targetUrl?: string;
  readonly nearbyText?: string;
  readonly recordFingerprint?: string;
  readonly frameUrl?: string;
}

export interface ActionRequestContext {
  readonly action: ActionKind;
  readonly targetUrl?: string;
  readonly key?: string;
  readonly pageUrl?: string;
}

export interface TargetSnapshot {
  readonly ref: string;
  readonly accessibleName: string;
  readonly recordFingerprint: string;
  readonly formAction: string;
  readonly formMethod: string;
  readonly role: string;
  readonly tagName: string;
  readonly inputType: string;
  readonly targetUrl: string;
  readonly decisionLevel: ActionDecisionLevel;
}

export interface ActionClassification {
  readonly level: ActionDecisionLevel;
  readonly reasons: readonly ActionRiskReason[];
  readonly summary: string;
  readonly snapshot: TargetSnapshot;
}

export type ToctouResult =
  | { readonly ok: true; readonly classification: ActionClassification }
  | {
      readonly ok: false;
      readonly code: 'TARGET_CHANGED';
      readonly reason: string;
      readonly changes: readonly string[];
      readonly currentClassification?: ActionClassification;
    };

const PAYMENT_KEYWORDS_RE =
  /\b(pay\s*now|pay|place\s+order|complete\s+(order|purchase)|submit\s+order|buy\s*now|check\s*out|purchase|donate|confirm\s+payment|authorize\s+payment|process\s+payment|card\s+number|cvv|cvc|csc|security\s+code|billing\s+info)\b/i;
const PAYMENT_URL_PATH_RE =
  /\/(checkout|pay|payment|payments|billing|order\/confirm|cart\/checkout)(\/|$|\?|#)/i;
const CURRENCY_TOKEN_RE =
  /(?:[$€£¥₹]\s*\d[\d,]*(?:\.\d{1,2})?|\b\d[\d,]*(?:\.\d{1,2})?\s*(?:USD|EUR|GBP|CAD|AUD|JPY|INR)\b)/i;
const TRANSACTION_VERB_RE =
  /\b(pay|buy|order|purchase|checkout|subscribe|donate|confirm|complete|charge|tip)\b/i;
const AUTH_KEYWORDS_RE =
  /\b(sign\s*in|log\s*in|authenticate|passkey|security\s+key|two-factor|2fa|mfa|otp|one-time\s+code|verification\s+code|authenticator|password)\b/i;
const AUTH_URL_PATH_RE =
  /\/(login|signin|sign-in|auth|sso|mfa|2fa|otp|webauthn|passkey)(\/|$|\?|#)/i;
const CAPTCHA_RE =
  /\b(captcha|recaptcha|g-recaptcha|hcaptcha|turnstile|cf-turnstile|arkose|funcaptcha|i\s+am\s+not\s+a\s+robot|verify\s+you\s+are\s+human|human\s+verification)\b/i;
const DESTRUCTIVE_KEYWORDS_RE =
  /\b(delete|remove|destroy|erase|purge|revoke|close\s+account|deactivate|terminate|cancel\s+subscription|cancel\s+plan|unsubscribe|transfer|wire|send\s+money|withdraw|wipe|disconnect|unlink|ban)\b/i;
const PUBLISH_OR_SUBMIT_KEYWORDS_RE =
  /\b(send|post|publish|reply|comment|submit|apply|save\s+changes|update\s+settings|share|invite|broadcast|approve|place|book|reserve)\b/i;
const OAUTH_CONSENT_RE =
  /\b(authorize|grant\s+access|allow\s+access|consent|accept\s+permissions|connect\s+app|allow\s+app)\b/i;
const OAUTH_URL_PATH_RE = /\/(oauth|oauth2|authorize|consent)(\/|$|\?|#)/i;

const NON_GET_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const AUTH_AUTOCOMPLETE = new Set([
  'current-password',
  'new-password',
  'one-time-code',
  'webauthn',
]);
const READ_ONLY_RE = /^(?:read_page|capture_view|scroll|ask_user)$/;
const RISK_RANK: Record<ActionDecisionLevel, number> = {
  allow: 0,
  confirm: 1,
  takeover: 2,
};
const DIFF_FIELDS = [
  'accessibleName',
  'recordFingerprint',
  'formAction',
  'formMethod',
  'role',
  'tagName',
  'inputType',
  'targetUrl',
] as const;

const normWs = (v: string | undefined): string =>
  (v ?? '').trim().replace(/\s+/g, ' ');
const normLo = (v: string | undefined): string => normWs(v).toLowerCase();

function resolveUrl(
  raw: string | undefined,
  base: string | undefined,
): string | undefined {
  if (!raw) return undefined;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw.trim()) || !base) return raw;
  try {
    return new URL(raw, base).href;
  } catch {
    return raw;
  }
}

function safeUrl(url: string | undefined) {
  if (!url) return null;
  const p = canonicalizeUrl(url);
  return p.ok ? p : null;
}

function isCrossOriginOrDisallowed(
  pageOrigin: string | null,
  url: string | undefined,
): boolean {
  if (!url) return false;
  const origin = safeUrl(url)?.origin ?? null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url.trim()) && origin === null) {
    return true;
  }
  return pageOrigin !== null && origin !== null && pageOrigin !== origin;
}

function buildSignals(meta: LiveTargetMetadata, request: ActionRequestContext) {
  const snap: TargetSnapshot = {
    ref: meta.ref ?? '',
    accessibleName: normWs(
      meta.accessibleName ??
        meta.ariaLabel ??
        meta.textContent ??
        meta.title ??
        meta.placeholder,
    ),
    recordFingerprint: meta.recordFingerprint ?? '',
    formAction: normWs(meta.formAction),
    formMethod: normWs(meta.formMethod).toUpperCase(),
    role: normLo(meta.role),
    tagName: normLo(meta.tagName),
    inputType: normLo(meta.inputType),
    targetUrl: normWs(meta.targetUrl),
    decisionLevel: 'allow',
  };
  const pageUrl = request.pageUrl ?? meta.pageUrl;
  const targetUrl = resolveUrl(request.targetUrl ?? meta.targetUrl, pageUrl);
  const resolvedFormAction = resolveUrl(meta.formAction, pageUrl);
  const isBtn =
    snap.tagName === 'button' ||
    snap.role === 'button' ||
    (snap.tagName === 'input' &&
      (snap.inputType === 'submit' || snap.inputType === 'button'));
  const isActKey =
    request.key === 'Enter' ||
    (request.key === ' ' && (isBtn || meta.isSubmitControl === true));
  const page = safeUrl(pageUrl);
  const target = safeUrl(targetUrl ?? resolvedFormAction);
  const m = meta;
  return {
    meta,
    snap,
    action: request.action,
    targetUrl,
    resolvedFormAction,
    targetText: [
      m.accessibleName,
      m.ariaLabel,
      m.textContent,
      m.title,
      m.placeholder,
      m.nameAttr,
      m.idAttr,
      m.className,
      m.frameUrl,
    ]
      .filter(Boolean)
      .join(' '),
    nearbyText: normWs(m.nearbyText),
    autocomplete: normLo(m.autocomplete),
    pageOrigin: page?.origin ?? null,
    pagePath: page?.pathname ?? '',
    targetPath: target?.pathname ?? '',
    isSubmit:
      m.isSubmitControl === true ||
      (request.action === 'click' && isBtn) ||
      (request.action === 'press_key' && isActKey),
  };
}

type Ctx = ReturnType<typeof buildSignals>;

const pathMatches = (c: Ctx, re: RegExp): boolean =>
  re.test(c.pagePath) || re.test(c.targetPath);

function collectTakeoverReasons(c: Ctx): ActionRiskReason[] {
  const reasons: ActionRiskReason[] = [];
  const { meta, snap, targetText, nearbyText, isSubmit: act } = c;
  const name = snap.accessibleName;
  if (meta.isFileSystemPicker) reasons.push('FILE_SYSTEM_PICKER');
  if (CAPTCHA_RE.test(targetText) || CAPTCHA_RE.test(nearbyText)) {
    reasons.push('CAPTCHA_CHALLENGE');
  }
  const hasCurrency =
    CURRENCY_TOKEN_RE.test(name) || CURRENCY_TOKEN_RE.test(nearbyText);
  if (
    PAYMENT_KEYWORDS_RE.test(targetText) ||
    c.autocomplete.startsWith('cc-') ||
    (meta.hasPaymentInput === true && act) ||
    (pathMatches(c, PAYMENT_URL_PATH_RE) &&
      (act || TRANSACTION_VERB_RE.test(name))) ||
    (hasCurrency && act && TRANSACTION_VERB_RE.test(`${name} ${nearbyText}`))
  ) {
    reasons.push('PAYMENT_OR_CHECKOUT');
  }
  if (
    snap.inputType === 'password' ||
    AUTH_AUTOCOMPLETE.has(c.autocomplete) ||
    (meta.hasPasswordInput === true && act) ||
    AUTH_KEYWORDS_RE.test(name) ||
    (AUTH_KEYWORDS_RE.test(targetText) && (snap.tagName === 'input' || act)) ||
    (pathMatches(c, AUTH_URL_PATH_RE) &&
      act &&
      (snap.inputType === 'password' ||
        AUTH_KEYWORDS_RE.test(`${name} ${nearbyText}`) ||
        meta.hasPasswordInput === true))
  ) {
    reasons.push('AUTH_OR_CREDENTIAL');
  }
  return reasons;
}

function collectConfirmReasons(c: Ctx): ActionRiskReason[] {
  const reasons: ActionRiskReason[] = [];
  const { snap, action, isSubmit: act, pageOrigin } = c;
  const name = snap.accessibleName;
  if (action === 'upload_file' || snap.inputType === 'file') {
    reasons.push('FILE_UPLOAD');
  }
  if (
    OAUTH_CONSENT_RE.test(name) ||
    (pathMatches(c, OAUTH_URL_PATH_RE) && act)
  ) {
    reasons.push('OAUTH_OR_CONSENT');
  }
  if (DESTRUCTIVE_KEYWORDS_RE.test(name)) reasons.push('DESTRUCTIVE_ACTION');
  if (
    act &&
    (NON_GET_METHODS.has(snap.formMethod) ||
      PUBLISH_OR_SUBMIT_KEYWORDS_RE.test(name))
  ) {
    reasons.push('PUBLISH_OR_SUBMIT');
  }
  const isFormSubmit = act && c.resolvedFormAction !== undefined;
  const isNav =
    action === 'navigate' ||
    action === 'manage_tabs' ||
    (action === 'click' && (snap.tagName === 'a' || snap.role === 'link')) ||
    isFormSubmit;
  if (
    (isFormSubmit &&
      isCrossOriginOrDisallowed(pageOrigin, c.resolvedFormAction)) ||
    (isNav && isCrossOriginOrDisallowed(pageOrigin, c.targetUrl))
  ) {
    reasons.push('CROSS_ORIGIN_NAVIGATION');
  }
  return reasons;
}

export function classifyAction(
  meta: LiveTargetMetadata,
  request: ActionRequestContext,
): ActionClassification {
  const ctx = buildSignals(meta, request);
  if (READ_ONLY_RE.test(request.action)) {
    return {
      level: 'allow',
      reasons: ['READ_ONLY'],
      summary: `Action "${request.action}" is non-mutating`,
      snapshot: ctx.snap,
    };
  }
  const takeover = collectTakeoverReasons(ctx);
  if (takeover.length > 0) {
    return {
      level: 'takeover',
      reasons: takeover,
      summary: `Human takeover required: ${takeover.join(', ')}`,
      snapshot: { ...ctx.snap, decisionLevel: 'takeover' },
    };
  }
  const confirm = collectConfirmReasons(ctx);
  if (confirm.length > 0) {
    return {
      level: 'confirm',
      reasons: confirm,
      summary: `User confirmation required: ${confirm.join(', ')}`,
      snapshot: { ...ctx.snap, decisionLevel: 'confirm' },
    };
  }
  return {
    level: 'allow',
    reasons: ['BENIGN_INTERACTION'],
    summary: 'Interaction matches no sensitive or destructive criteria',
    snapshot: ctx.snap,
  };
}

export function verifyActionTarget(
  expected: TargetSnapshot,
  live: LiveTargetMetadata | null | undefined,
  request: ActionRequestContext,
): ToctouResult {
  if (!live) {
    return {
      ok: false,
      code: 'TARGET_CHANGED',
      reason: 'Target element disappeared before dispatch',
      changes: ['target_missing'],
    };
  }
  const cls = classifyAction(live, request);
  const cur = cls.snapshot;
  const changes: string[] = [];
  if (expected.ref && cur.ref && expected.ref !== cur.ref) {
    changes.push(`ref: "${expected.ref}" -> "${cur.ref}"`);
  }
  for (const f of DIFF_FIELDS) {
    if (expected[f] !== cur[f]) {
      changes.push(`${f}: "${expected[f]}" -> "${cur[f]}"`);
    }
  }
  const escalated = RISK_RANK[cls.level] > RISK_RANK[expected.decisionLevel];
  if (changes.length === 0 && !escalated) {
    return { ok: true, classification: cls };
  }
  const reasonParts: string[] = [];
  if (changes.length > 0) reasonParts.push(`mutated [${changes.join('; ')}]`);
  if (escalated) {
    reasonParts.push(
      `risk escalated ${expected.decisionLevel} -> ${cls.level}`,
    );
  }
  return {
    ok: false,
    code: 'TARGET_CHANGED',
    reason: `TOCTOU verification aborted: ${reasonParts.join(', ')}`,
    changes,
    currentClassification: cls,
  };
}
