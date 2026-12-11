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

export interface ToctouSuccess {
  readonly ok: true;
  readonly classification: ActionClassification;
}

export interface ToctouAbort {
  readonly ok: false;
  readonly code: 'TARGET_CHANGED';
  readonly reason: string;
  readonly changes: readonly string[];
  readonly currentClassification?: ActionClassification;
}

export type ToctouResult = ToctouSuccess | ToctouAbort;

const PAYMENT_KEYWORDS_RE =
  /\b(pay\s*now|pay|place\s+order|complete\s+(order|purchase)|submit\s+order|buy\s*now|checkout|check\s*out|purchase|donate|confirm\s+payment|authorize\s+payment|process\s+payment|card\s+number|cvv|cvc|csc|security\s+code|billing\s+info)\b/i;

const PAYMENT_URL_PATH_RE =
  /\/(checkout|pay|payment|payments|billing|order\/confirm|cart\/checkout)(\/|$|\?|#)/i;

const CURRENCY_TOKEN_RE =
  /(?:[$€£¥₹]\s*\d[\d,]*(?:\.\d{1,2})?|\b\d[\d,]*(?:\.\d{1,2})?\s*(?:USD|EUR|GBP|CAD|AUD|JPY|INR)\b)/i;

const TRANSACTION_VERB_RE =
  /\b(pay|buy|order|purchase|checkout|subscribe|donate|confirm|complete|charge|tip)\b/i;

const AUTH_KEYWORDS_RE =
  /\b(sign\s*in|log\s*in|login|authenticate|passkey|security\s+key|two-factor|2fa|mfa|otp|one-time\s+code|verification\s+code|authenticator|password)\b/i;

const AUTH_URL_PATH_RE =
  /\/(login|signin|sign-in|auth|sso|mfa|2fa|otp|webauthn|passkey)(\/|$|\?|#)/i;

const CAPTCHA_RE =
  /\b(captcha|recaptcha|g-recaptcha|hcaptcha|turnstile|cf-turnstile|arkose|funcaptcha|i\s+am\s+not\s+a\s+robot|verify\s+you\s+are\s+human|human\s+verification)\b/i;

const DESTRUCTIVE_KEYWORDS_RE =
  /\b(delete|remove|destroy|erase|purge|revoke|close\s+account|delete\s+account|deactivate|terminate|cancel\s+subscription|cancel\s+plan|unsubscribe|transfer|wire|send\s+money|withdraw|wipe|disconnect|unlink|ban)\b/i;

const PUBLISH_OR_SUBMIT_KEYWORDS_RE =
  /\b(send|post|publish|reply|comment|submit|apply|save\s+changes|update\s+settings|share|invite|broadcast|approve|place|book|reserve)\b/i;

const OAUTH_CONSENT_RE =
  /\b(authorize|grant\s+access|allow\s+access|consent|accept\s+permissions|connect\s+app|allow\s+app)\b/i;

const OAUTH_URL_PATH_RE = /\/(oauth|oauth2|authorize|consent)(\/|$|\?|#)/i;

const NON_GET_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const RISK_RANK: Record<ActionDecisionLevel, number> = {
  allow: 0,
  confirm: 1,
  takeover: 2,
};

function normalizeWhitespace(value: string | undefined): string {
  return (value ?? '').trim().replace(/\s+/g, ' ');
}

function resolveAccessibleName(meta: LiveTargetMetadata): string {
  return normalizeWhitespace(
    meta.accessibleName ??
      meta.ariaLabel ??
      meta.textContent ??
      meta.title ??
      meta.placeholder,
  );
}

function resolveUrlAgainstPage(
  rawTarget: string | undefined,
  pageUrl: string | undefined,
): string | undefined {
  if (!rawTarget) {
    return undefined;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawTarget.trim())) {
    return rawTarget;
  }
  if (pageUrl) {
    try {
      return new URL(rawTarget, pageUrl).href;
    } catch {
      return rawTarget;
    }
  }
  return rawTarget;
}

function safeCanonicalOrigin(url: string | undefined): string | null {
  if (!url) {
    return null;
  }
  const parsed = canonicalizeUrl(url);
  return parsed.ok ? parsed.origin : null;
}

function safePathname(url: string | undefined): string {
  if (!url) {
    return '';
  }
  const parsed = canonicalizeUrl(url);
  return parsed.ok ? parsed.pathname : '';
}

function collectTargetStrings(meta: LiveTargetMetadata): string {
  return [
    meta.accessibleName,
    meta.ariaLabel,
    meta.textContent,
    meta.title,
    meta.placeholder,
    meta.nameAttr,
    meta.idAttr,
    meta.className,
    meta.frameUrl,
  ]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .join(' ');
}

export function createTargetSnapshot(
  meta: LiveTargetMetadata,
  decisionLevel: ActionDecisionLevel,
): TargetSnapshot {
  return {
    ref: meta.ref ?? '',
    accessibleName: resolveAccessibleName(meta),
    recordFingerprint: meta.recordFingerprint ?? '',
    formAction: normalizeWhitespace(meta.formAction),
    formMethod: normalizeWhitespace(meta.formMethod).toUpperCase(),
    role: normalizeWhitespace(meta.role).toLowerCase(),
    tagName: normalizeWhitespace(meta.tagName).toLowerCase(),
    inputType: normalizeWhitespace(meta.inputType).toLowerCase(),
    targetUrl: normalizeWhitespace(meta.targetUrl),
    decisionLevel,
  };
}

export function classifyAction(
  meta: LiveTargetMetadata,
  request: ActionRequestContext,
): ActionClassification {
  const { action } = request;
  const pageUrl = request.pageUrl ?? meta.pageUrl;
  const rawTargetUrl = request.targetUrl ?? meta.targetUrl;
  const targetUrl = resolveUrlAgainstPage(rawTargetUrl, pageUrl);

  if (
    action === 'read_page' ||
    action === 'capture_view' ||
    action === 'scroll' ||
    action === 'ask_user'
  ) {
    return {
      level: 'allow',
      reasons: ['READ_ONLY'],
      summary: `Action "${action}" is non-mutating`,
      snapshot: createTargetSnapshot(meta, 'allow'),
    };
  }

  const takeoverReasons = new Set<ActionRiskReason>();
  const confirmReasons = new Set<ActionRiskReason>();

  const accessibleName = resolveAccessibleName(meta);
  const targetText = collectTargetStrings(meta);
  const nearbyText = normalizeWhitespace(meta.nearbyText);
  const autocomplete = (meta.autocomplete ?? '').trim().toLowerCase();
  const inputType = (meta.inputType ?? '').trim().toLowerCase();
  const tagName = (meta.tagName ?? '').trim().toLowerCase();
  const role = (meta.role ?? '').trim().toLowerCase();
  const formMethod = (meta.formMethod ?? '').trim().toUpperCase();
  const pagePath = safePathname(pageUrl);
  const resolvedFormAction = resolveUrlAgainstPage(meta.formAction, pageUrl);
  const targetPath = safePathname(targetUrl ?? resolvedFormAction);

  const isButtonOrSubmitControl =
    tagName === 'button' ||
    role === 'button' ||
    (tagName === 'input' && (inputType === 'submit' || inputType === 'button'));

  const isActivationKey =
    request.key === 'Enter' ||
    (request.key === ' ' &&
      (isButtonOrSubmitControl || meta.isSubmitControl === true));

  const isSubmitOrActivation =
    meta.isSubmitControl === true ||
    (action === 'click' && isButtonOrSubmitControl) ||
    (action === 'press_key' && isActivationKey);

  // --- TAKEOVER checks (highest risk) ---
  if (meta.isFileSystemPicker) {
    takeoverReasons.add('FILE_SYSTEM_PICKER');
  }

  if (CAPTCHA_RE.test(targetText) || CAPTCHA_RE.test(nearbyText)) {
    takeoverReasons.add('CAPTCHA_CHALLENGE');
  }

  const hasCurrencyContext =
    CURRENCY_TOKEN_RE.test(accessibleName) ||
    CURRENCY_TOKEN_RE.test(nearbyText);
  const hasPaymentKeyword =
    PAYMENT_KEYWORDS_RE.test(accessibleName) ||
    PAYMENT_KEYWORDS_RE.test(targetText) ||
    autocomplete.startsWith('cc-') ||
    (meta.hasPaymentInput === true && isSubmitOrActivation);
  const hasPaymentUrlWithAction =
    (PAYMENT_URL_PATH_RE.test(pagePath) ||
      PAYMENT_URL_PATH_RE.test(targetPath)) &&
    (isSubmitOrActivation || TRANSACTION_VERB_RE.test(accessibleName));
  const hasCurrencyWithTransaction =
    hasCurrencyContext &&
    isSubmitOrActivation &&
    TRANSACTION_VERB_RE.test(`${accessibleName} ${nearbyText}`);

  if (
    hasPaymentKeyword ||
    hasPaymentUrlWithAction ||
    hasCurrencyWithTransaction
  ) {
    takeoverReasons.add('PAYMENT_OR_CHECKOUT');
  }

  const isAuthAutocomplete =
    autocomplete === 'current-password' ||
    autocomplete === 'new-password' ||
    autocomplete === 'one-time-code' ||
    autocomplete === 'webauthn';
  const isPasswordOrAuthInput =
    inputType === 'password' ||
    isAuthAutocomplete ||
    (meta.hasPasswordInput === true && isSubmitOrActivation);
  const hasAuthKeyword =
    AUTH_KEYWORDS_RE.test(accessibleName) ||
    (AUTH_KEYWORDS_RE.test(targetText) &&
      (tagName === 'input' || isSubmitOrActivation));
  const hasAuthPathSubmit =
    (AUTH_URL_PATH_RE.test(pagePath) || AUTH_URL_PATH_RE.test(targetPath)) &&
    isSubmitOrActivation &&
    (inputType === 'password' ||
      AUTH_KEYWORDS_RE.test(`${accessibleName} ${nearbyText}`) ||
      meta.hasPasswordInput === true);

  if (isPasswordOrAuthInput || hasAuthKeyword || hasAuthPathSubmit) {
    takeoverReasons.add('AUTH_OR_CREDENTIAL');
  }

  if (takeoverReasons.size > 0) {
    const reasons = [...takeoverReasons];
    return {
      level: 'takeover',
      reasons,
      summary: `Human takeover required: ${reasons.join(', ')}`,
      snapshot: createTargetSnapshot(meta, 'takeover'),
    };
  }

  // --- CONFIRM checks ---
  if (action === 'upload_file' || inputType === 'file') {
    confirmReasons.add('FILE_UPLOAD');
  }

  if (
    OAUTH_CONSENT_RE.test(accessibleName) ||
    ((OAUTH_URL_PATH_RE.test(pagePath) || OAUTH_URL_PATH_RE.test(targetPath)) &&
      isSubmitOrActivation)
  ) {
    confirmReasons.add('OAUTH_OR_CONSENT');
  }

  if (DESTRUCTIVE_KEYWORDS_RE.test(accessibleName)) {
    confirmReasons.add('DESTRUCTIVE_ACTION');
  }

  const isNonGetFormSubmit =
    NON_GET_METHODS.has(formMethod) && isSubmitOrActivation;
  if (
    isNonGetFormSubmit ||
    (PUBLISH_OR_SUBMIT_KEYWORDS_RE.test(accessibleName) && isSubmitOrActivation)
  ) {
    confirmReasons.add('PUBLISH_OR_SUBMIT');
  }

  const pageOrigin = safeCanonicalOrigin(pageUrl);
  const isFormSubmitNavigation =
    isSubmitOrActivation && resolvedFormAction !== undefined;
  const isLinkOrNavIntent =
    action === 'navigate' ||
    action === 'manage_tabs' ||
    (action === 'click' && (tagName === 'a' || role === 'link'));
  const isNavigationIntent = isLinkOrNavIntent || isFormSubmitNavigation;

  const isCrossOriginOrDisallowed = (
    candidateUrl: string | undefined,
  ): boolean => {
    if (!candidateUrl) {
      return false;
    }
    const candidateOrigin = safeCanonicalOrigin(candidateUrl);
    const hasExplicitDisallowedScheme =
      /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidateUrl.trim()) &&
      candidateOrigin === null;
    return (
      hasExplicitDisallowedScheme ||
      (pageOrigin !== null &&
        candidateOrigin !== null &&
        pageOrigin !== candidateOrigin)
    );
  };

  if (
    (isFormSubmitNavigation && isCrossOriginOrDisallowed(resolvedFormAction)) ||
    (isNavigationIntent && isCrossOriginOrDisallowed(targetUrl))
  ) {
    confirmReasons.add('CROSS_ORIGIN_NAVIGATION');
  }

  if (confirmReasons.size > 0) {
    const reasons = [...confirmReasons];
    return {
      level: 'confirm',
      reasons,
      summary: `User confirmation required: ${reasons.join(', ')}`,
      snapshot: createTargetSnapshot(meta, 'confirm'),
    };
  }

  return {
    level: 'allow',
    reasons: ['BENIGN_INTERACTION'],
    summary: 'Interaction matches no sensitive or destructive criteria',
    snapshot: createTargetSnapshot(meta, 'allow'),
  };
}

export function verifyActionTarget(
  expected: TargetSnapshot,
  liveMetadata: LiveTargetMetadata | null | undefined,
  request: ActionRequestContext,
): ToctouResult {
  if (!liveMetadata) {
    return {
      ok: false,
      code: 'TARGET_CHANGED',
      reason: 'Target element disappeared before dispatch',
      changes: ['target_missing'],
    };
  }

  const currentClassification = classifyAction(liveMetadata, request);
  const current = currentClassification.snapshot;
  const changes: string[] = [];

  if (expected.ref && current.ref && expected.ref !== current.ref) {
    changes.push(`ref: "${expected.ref}" -> "${current.ref}"`);
  }
  if (expected.accessibleName !== current.accessibleName) {
    changes.push(
      `accessibleName: "${expected.accessibleName}" -> "${current.accessibleName}"`,
    );
  }
  if (expected.recordFingerprint !== current.recordFingerprint) {
    changes.push(
      `recordFingerprint: "${expected.recordFingerprint}" -> "${current.recordFingerprint}"`,
    );
  }
  if (expected.formAction !== current.formAction) {
    changes.push(
      `formAction: "${expected.formAction}" -> "${current.formAction}"`,
    );
  }
  if (expected.formMethod !== current.formMethod) {
    changes.push(
      `formMethod: "${expected.formMethod}" -> "${current.formMethod}"`,
    );
  }
  if (expected.role !== current.role) {
    changes.push(`role: "${expected.role}" -> "${current.role}"`);
  }
  if (expected.tagName !== current.tagName) {
    changes.push(`tagName: "${expected.tagName}" -> "${current.tagName}"`);
  }
  if (expected.inputType !== current.inputType) {
    changes.push(
      `inputType: "${expected.inputType}" -> "${current.inputType}"`,
    );
  }
  if (expected.targetUrl !== current.targetUrl) {
    changes.push(
      `targetUrl: "${expected.targetUrl}" -> "${current.targetUrl}"`,
    );
  }

  const riskEscalated =
    RISK_RANK[currentClassification.level] > RISK_RANK[expected.decisionLevel];

  if (changes.length > 0 || riskEscalated) {
    const summaryParts: string[] = [];
    if (changes.length > 0) {
      summaryParts.push(`mutated [${changes.join('; ')}]`);
    }
    if (riskEscalated) {
      summaryParts.push(
        `risk escalated ${expected.decisionLevel} -> ${currentClassification.level}`,
      );
    }
    return {
      ok: false,
      code: 'TARGET_CHANGED',
      reason: `TOCTOU verification aborted: ${summaryParts.join(', ')}`,
      changes,
      currentClassification,
    };
  }

  return {
    ok: true,
    classification: currentClassification,
  };
}
