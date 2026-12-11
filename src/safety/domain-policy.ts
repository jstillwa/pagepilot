export type DomainBlockReason =
  | 'EMPTY_URL'
  | 'MALFORMED_URL'
  | 'PRIVILEGED_SCHEME'
  | 'DISALLOWED_SCHEME'
  | 'USERINFO_NOT_ALLOWED'
  | 'OBFUSCATED_IP'
  | 'BLOCKED_BY_POLICY'
  | 'GUARDLIST_BLOCKED'
  | 'NOT_IN_ALLOWLIST';

export interface CanonicalUrlResult {
  readonly ok: true;
  readonly canonicalUrl: string;
  readonly origin: string;
  readonly protocol: 'http:' | 'https:';
  readonly hostname: string;
  readonly port: string;
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

export interface CanonicalUrlFailure {
  readonly ok: false;
  readonly reason: DomainBlockReason;
  readonly detail: string;
}

export type CanonicalizeOutcome = CanonicalUrlResult | CanonicalUrlFailure;

export interface DomainPolicyConfig {
  readonly allowlist?: readonly string[];
  readonly blocklist?: readonly string[];
  readonly includeDefaultGuardlist?: boolean;
  readonly guardlistOverrides?: readonly string[];
}

export interface DomainPolicyDecision {
  readonly allowed: boolean;
  readonly reason?: DomainBlockReason;
  readonly detail?: string;
  readonly matchedRule?: string;
  readonly canonicalUrl?: string;
  readonly hostname?: string;
  readonly origin?: string;
}

const PRIVILEGED_SCHEMES = new Set([
  'chrome',
  'edge',
  'about',
  'file',
  'javascript',
  'data',
  'vbscript',
  'blob',
  'filesystem',
  'view-source',
  'devtools',
  'opera',
  'vivaldi',
  'brave',
  'resource',
  'jar',
  'wyciwyg',
]);

export const DEFAULT_GUARDLIST_DOMAINS: readonly string[] = [
  // Password managers
  '1password.com',
  'bitwarden.com',
  'lastpass.com',
  'dashlane.com',
  'keepersecurity.com',
  'nordpass.com',
  'pass.proton.me',
  'roboform.com',
  'enpass.io',
  // Identity providers & SSO
  'accounts.google.com',
  'login.microsoftonline.com',
  'login.live.com',
  'appleid.apple.com',
  'id.apple.com',
  'okta.com',
  'oktapreview.com',
  'auth0.com',
  'onelogin.com',
  'duosecurity.com',
  'pingidentity.com',
  'pingone.com',
  'jumpcloud.com',
  // Banking, brokerages, crypto, and payment processors
  'chase.com',
  'bankofamerica.com',
  'wellsfargo.com',
  'citibank.com',
  'citi.com',
  'capitalone.com',
  'usbank.com',
  'pnc.com',
  'td.com',
  'hsbc.com',
  'barclays.co.uk',
  'lloydsbank.com',
  'natwest.com',
  'santander.co.uk',
  'americanexpress.com',
  'discover.com',
  'paypal.com',
  'venmo.com',
  'wise.com',
  'revolut.com',
  'stripe.com',
  'schwab.com',
  'fidelity.com',
  'vanguard.com',
  'etrade.com',
  'robinhood.com',
  'coinbase.com',
  'kraken.com',
  'binance.com',
  'mercury.com',
  'brex.com',
  'plaid.com',
  // Cloud metadata endpoints
  '169.254.169.254',
  'metadata.google.internal',
];

const CONTROL_OR_INVISIBLE_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally detecting C0/DEL control chars in untrusted URLs
  /[\u0000-\u001f\u007f\u200b-\u200d\ufeff\u202a-\u202e\u2066-\u2069]/;

const RAW_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

const EMBEDDED_IPV4_IN_IPV6_RE =
  /^\[::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/i;

function normalizeIpv6Host(canonicalHost: string): string {
  const match = EMBEDDED_IPV4_IN_IPV6_RE.exec(canonicalHost);
  if (!match) {
    return canonicalHost;
  }
  const hi = Number.parseInt(match[1] ?? '0', 16);
  const lo = Number.parseInt(match[2] ?? '0', 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function extractRawAuthorityHost(trimmed: string): string | null {
  const schemeMatch = RAW_SCHEME_RE.exec(trimmed);
  if (!schemeMatch) {
    return null;
  }
  const afterScheme = trimmed.slice(schemeMatch[0].length);
  if (!afterScheme.startsWith('//')) {
    return null;
  }
  const rest = afterScheme.slice(2);
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);

  // Backslashes or '@' userinfo delimiters in authority are rejected
  if (authority.includes('\\') || authority.includes('@')) {
    return null;
  }

  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    if (closeIdx === -1) {
      return null;
    }
    return authority.slice(0, closeIdx + 1);
  }

  const colonIdx = authority.indexOf(':');
  return colonIdx === -1 ? authority : authority.slice(0, colonIdx);
}

function isObfuscatedIpHost(rawHost: string): boolean {
  const host = rawHost.replace(/\.+$/, '').toLowerCase();
  if (!host) {
    return false;
  }
  if (host.startsWith('[') && host.endsWith(']')) {
    // Reject IPv4-mapped/hex-obfuscated IPv6 loopback/unspecified shortcuts if malformed
    return false;
  }

  // Single integer / dword IP (e.g. 2130706433) or hex integer (0x7f000001)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    return true;
  }

  const parts = host.split('.');
  // Multi-part numeric host with 2-4 parts where any part uses hex (0x...),
  // octal (leading 0 with >1 digits), or shorthand IPv4 (<4 all-numeric parts like 127.1)
  const allNumericLike = parts.every((p) => /^(0x[0-9a-f]+|\d+)$/i.test(p));
  if (allNumericLike) {
    if (parts.length < 4) {
      return true;
    }
    for (const part of parts) {
      if (part.startsWith('0x')) {
        return true;
      }
      if (part.length > 1 && part.startsWith('0')) {
        return true;
      }
    }
  }

  return false;
}

export function isPrivilegedScheme(scheme: string): boolean {
  const normalized = scheme.replace(/:$/, '').toLowerCase();
  return (
    PRIVILEGED_SCHEMES.has(normalized) || normalized.endsWith('-extension')
  );
}

export function canonicalizeUrl(rawUrl: string): CanonicalizeOutcome {
  if (typeof rawUrl !== 'string') {
    return {
      ok: false,
      reason: 'MALFORMED_URL',
      detail: 'URL must be a string',
    };
  }

  if (CONTROL_OR_INVISIBLE_RE.test(rawUrl)) {
    return {
      ok: false,
      reason: 'MALFORMED_URL',
      detail: 'URL contains control or invisible characters',
    };
  }

  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'EMPTY_URL', detail: 'URL is empty' };
  }

  const schemeMatch = RAW_SCHEME_RE.exec(trimmed);
  if (!schemeMatch) {
    return {
      ok: false,
      reason: 'MALFORMED_URL',
      detail: 'URL is missing a valid scheme',
    };
  }

  const rawScheme = (schemeMatch[1] ?? '').toLowerCase();
  if (isPrivilegedScheme(rawScheme)) {
    return {
      ok: false,
      reason: 'PRIVILEGED_SCHEME',
      detail: `Privileged scheme "${rawScheme}:" is blocked`,
    };
  }

  if (rawScheme !== 'http' && rawScheme !== 'https') {
    return {
      ok: false,
      reason: 'DISALLOWED_SCHEME',
      detail: `Scheme "${rawScheme}:" is not allowed`,
    };
  }

  const afterScheme = trimmed.slice(schemeMatch[0].length);
  if (!afterScheme.startsWith('//')) {
    return {
      ok: false,
      reason: 'MALFORMED_URL',
      detail: 'HTTP(S) URL must include "//" authority prefix',
    };
  }

  const rawAuthority = extractRawAuthorityHost(trimmed);
  if (rawAuthority === null || rawAuthority.length === 0) {
    // Distinguish explicit '@' userinfo from general malformed authority
    const afterDoubleSlash = afterScheme.slice(2);
    const authSegment = afterDoubleSlash.split(/[/?#]/, 1)[0] ?? '';
    if (authSegment.includes('@')) {
      return {
        ok: false,
        reason: 'USERINFO_NOT_ALLOWED',
        detail: 'URLs containing username or password credentials are rejected',
      };
    }
    return {
      ok: false,
      reason: 'MALFORMED_URL',
      detail: 'Malformed URL authority',
    };
  }

  if (isObfuscatedIpHost(rawAuthority)) {
    return {
      ok: false,
      reason: 'OBFUSCATED_IP',
      detail: `Obfuscated IP hostname "${rawAuthority}" is rejected`,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      reason: 'MALFORMED_URL',
      detail: 'Failed WHATWG URL parsing',
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      reason: isPrivilegedScheme(parsed.protocol)
        ? 'PRIVILEGED_SCHEME'
        : 'DISALLOWED_SCHEME',
      detail: `Scheme "${parsed.protocol}" is not allowed`,
    };
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return {
      ok: false,
      reason: 'USERINFO_NOT_ALLOWED',
      detail: 'URLs containing username or password credentials are rejected',
    };
  }

  let strippedHost = parsed.hostname.replace(/\.+$/, '').toLowerCase();
  if (strippedHost === '[::]') {
    return {
      ok: false,
      reason: 'MALFORMED_URL',
      detail: 'Unspecified IPv6 host "[::]" is rejected',
    };
  }
  strippedHost = normalizeIpv6Host(strippedHost);
  if (
    strippedHost.length === 0 ||
    strippedHost.startsWith('.') ||
    strippedHost.includes('..') ||
    strippedHost === '0.0.0.0'
  ) {
    return {
      ok: false,
      reason: 'MALFORMED_URL',
      detail: 'URL has an invalid or empty hostname',
    };
  }

  parsed.hostname = strippedHost;

  return {
    ok: true,
    canonicalUrl: parsed.href,
    origin: parsed.origin,
    protocol: parsed.protocol,
    hostname: strippedHost,
    port: parsed.port,
    pathname: parsed.pathname,
    search: parsed.search,
    hash: parsed.hash,
  };
}

export function canonicalizeDomain(rawDomain: string): string | null {
  if (typeof rawDomain !== 'string') {
    return null;
  }
  let candidate = rawDomain.trim();
  if (!candidate || CONTROL_OR_INVISIBLE_RE.test(candidate)) {
    return null;
  }

  if (candidate.startsWith('*.')) {
    candidate = candidate.slice(2);
  }

  if (candidate.includes('://')) {
    const parsedUrl = canonicalizeUrl(candidate);
    return parsedUrl.ok ? parsedUrl.hostname : null;
  }

  // Reject path/query/userinfo fragments in bare domain patterns
  if (/[/?#\\@]/.test(candidate)) {
    return null;
  }

  const stripped = candidate.replace(/\.+$/, '').toLowerCase();
  if (!stripped || stripped.startsWith('.') || stripped.includes('..')) {
    return null;
  }
  if (isObfuscatedIpHost(stripped)) {
    return null;
  }

  try {
    const url = new URL(`https://${stripped}`);
    if (url.port !== '') {
      return null;
    }
    let normalized = url.hostname.replace(/\.+$/, '').toLowerCase();
    if (normalized === '[::]') {
      return null;
    }
    normalized = normalizeIpv6Host(normalized);
    if (!normalized || normalized === '0.0.0.0') {
      return null;
    }
    return normalized;
  } catch {
    return null;
  }
}

export function domainMatches(hostname: string, pattern: string): boolean {
  const normalizedHost = canonicalizeDomain(hostname);
  const normalizedPattern = canonicalizeDomain(pattern);
  if (!normalizedHost || !normalizedPattern) {
    return false;
  }
  return (
    normalizedHost === normalizedPattern ||
    normalizedHost.endsWith(`.${normalizedPattern}`)
  );
}

export function normalizeDomainList(entries: readonly string[] = []): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of entries) {
    const canonical = canonicalizeDomain(entry);
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      result.push(canonical);
    }
  }
  return result;
}

export function getEffectiveGuardlist(
  config: DomainPolicyConfig = {},
): string[] {
  if (config.includeDefaultGuardlist === false) {
    return [];
  }
  const overrides = normalizeDomainList(config.guardlistOverrides);
  return DEFAULT_GUARDLIST_DOMAINS.filter(
    (guardDomain) =>
      !overrides.some((override) => domainMatches(guardDomain, override)),
  );
}

export function evaluateDomainPolicy(
  rawUrl: string,
  policy: DomainPolicyConfig = {},
): DomainPolicyDecision {
  const canonical = canonicalizeUrl(rawUrl);
  if (!canonical.ok) {
    return {
      allowed: false,
      reason: canonical.reason,
      detail: canonical.detail,
    };
  }

  const { hostname, canonicalUrl, origin } = canonical;

  const blocklist = normalizeDomainList(policy.blocklist);
  for (const blocked of blocklist) {
    if (domainMatches(hostname, blocked)) {
      return {
        allowed: false,
        reason: 'BLOCKED_BY_POLICY',
        detail: `Hostname "${hostname}" matches blocklist rule "${blocked}"`,
        matchedRule: blocked,
        canonicalUrl,
        hostname,
        origin,
      };
    }
  }

  const guardlist = getEffectiveGuardlist(policy);
  const overrides = normalizeDomainList(policy.guardlistOverrides);
  const isGuardlistOverridden = overrides.some((override) =>
    domainMatches(hostname, override),
  );
  if (!isGuardlistOverridden) {
    for (const guarded of guardlist) {
      if (domainMatches(hostname, guarded)) {
        return {
          allowed: false,
          reason: 'GUARDLIST_BLOCKED',
          detail: `Hostname "${hostname}" matches default sensitive guardlist "${guarded}"`,
          matchedRule: guarded,
          canonicalUrl,
          hostname,
          origin,
        };
      }
    }
  }

  const allowlist = normalizeDomainList(policy.allowlist);
  if (allowlist.length > 0) {
    const matchedAllow = allowlist.find((allowed) =>
      domainMatches(hostname, allowed),
    );
    if (!matchedAllow) {
      return {
        allowed: false,
        reason: 'NOT_IN_ALLOWLIST',
        detail: `Hostname "${hostname}" is not in the configured allowlist`,
        canonicalUrl,
        hostname,
        origin,
      };
    }
    return {
      allowed: true,
      matchedRule: matchedAllow,
      canonicalUrl,
      hostname,
      origin,
    };
  }

  return {
    allowed: true,
    canonicalUrl,
    hostname,
    origin,
  };
}
