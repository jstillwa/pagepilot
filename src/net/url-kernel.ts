export type UrlBlockReason =
  | 'EMPTY_URL'
  | 'MALFORMED_URL'
  | 'PRIVILEGED_SCHEME'
  | 'DISALLOWED_SCHEME'
  | 'USERINFO_NOT_ALLOWED'
  | 'OBFUSCATED_IP';

export interface CanonicalHttpUrl {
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

export interface CanonicalHttpUrlFailure {
  readonly ok: false;
  readonly reason: UrlBlockReason;
  readonly detail: string;
}

export type CanonicalHttpUrlOutcome =
  | CanonicalHttpUrl
  | CanonicalHttpUrlFailure;

export const CONTROL_OR_INVISIBLE_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally detecting C0/DEL control chars in untrusted URLs
  /[\u0000-\u001f\u007f\u200b-\u200d\ufeff\u202a-\u202e\u2066-\u2069]/;

export const RAW_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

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

const RESTRICTED_EXTENSION_STORE_HOSTS = new Set([
  'chromewebstore.google.com',
  'addons.mozilla.org',
]);

export const BLOCKED_METADATA_HOSTS: ReadonlySet<string> = new Set([
  'metadata.google.internal',
  'metadata.goog',
  '169.254.169.254',
  '169.254.170.2',
]);

export const CLOUD_METADATA_DNR_HOSTS: readonly string[] = [
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata.goog',
  '[fd00:ec2::254]',
];

const EMBEDDED_IPV4_DOTTED_RE =
  /^::(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i;
const EMBEDDED_IPV4_HEX_RE = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i;

function failUrl(
  reason: UrlBlockReason,
  detail: string,
): CanonicalHttpUrlFailure {
  return { ok: false, reason, detail };
}

export function isPrivilegedScheme(scheme: string): boolean {
  const normalized = scheme.replace(/:$/, '').toLowerCase();
  return (
    PRIVILEGED_SCHEMES.has(normalized) || normalized.endsWith('-extension')
  );
}

export function isRestrictedBrowserStore(
  hostname: string,
  pathname: string,
): string | null {
  const host = hostname.replace(/\.+$/, '').toLowerCase();
  if (RESTRICTED_EXTENSION_STORE_HOSTS.has(host)) return host;
  const lowerPath = pathname.toLowerCase();
  if (host === 'chrome.google.com' && lowerPath.startsWith('/webstore')) {
    return 'chrome.google.com/webstore';
  }
  if (
    host === 'microsoftedge.microsoft.com' &&
    lowerPath.startsWith('/addons')
  ) {
    return 'microsoftedge.microsoft.com/addons';
  }
  return null;
}

export function stripBracketsAndTrailingDots(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

export function parseIpv4Quad(
  host: string,
): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  return a > 255 || b > 255 || c > 255 || d > 255 ? null : [a, b, c, d];
}

export function isLanIpv4(a: number, b: number): boolean {
  return (
    a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
  );
}

export function isAlwaysBlockedIpv4(a: number, b: number): boolean {
  return a === 0 || a >= 224 || (a === 169 && b === 254);
}

export function extractEmbeddedIpv4(
  host: string,
): [number, number, number, number] | null {
  const dotted = EMBEDDED_IPV4_DOTTED_RE.exec(host);
  if (dotted?.[1]) return parseIpv4Quad(dotted[1]);
  const hex = EMBEDDED_IPV4_HEX_RE.exec(host);
  if (hex?.[1] && hex?.[2]) {
    const hi = Number.parseInt(hex[1], 16);
    const lo = Number.parseInt(hex[2], 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  return null;
}

export function normalizeEmbeddedIpv4Host(canonicalHost: string): string {
  if (!canonicalHost.startsWith('[') || !canonicalHost.endsWith(']')) {
    return canonicalHost;
  }
  const embedded = extractEmbeddedIpv4(canonicalHost.slice(1, -1));
  return embedded ? embedded.join('.') : canonicalHost;
}

export function isLoopbackHost(hostname: string): boolean {
  const host = stripBracketsAndTrailingDots(hostname);
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

export function isAlwaysBlockedHost(hostname: string): boolean {
  const host = stripBracketsAndTrailingDots(hostname);
  if (!host) return true;
  if (
    BLOCKED_METADATA_HOSTS.has(host) ||
    host.endsWith('.metadata.google.internal') ||
    host.endsWith('.metadata.goog') ||
    host === 'fd00:ec2::254' ||
    /^fd00:0*ec2(?::0+){0,5}:0*254$/.test(host) ||
    host === '::' ||
    host === '::0' ||
    host === '0:0:0:0:0:0:0:0'
  ) {
    return true;
  }

  const ipv4 = parseIpv4Quad(host);
  if (ipv4) {
    if (ipv4[0] === 127 && host !== '127.0.0.1') return true;
    return isAlwaysBlockedIpv4(ipv4[0], ipv4[1]);
  }

  const embeddedV4 = extractEmbeddedIpv4(host);
  if (embeddedV4) {
    return (
      embeddedV4[0] === 127 || isAlwaysBlockedIpv4(embeddedV4[0], embeddedV4[1])
    );
  }

  // Block IPv6 link-local (fe80::/10) and multicast (ff00::/8)
  return /^fe[89ab][0-9a-f]:/.test(host) || /^ff[0-9a-f]{2}:/.test(host);
}

export function isLocalOrLanHost(hostname: string): boolean {
  const host = stripBracketsAndTrailingDots(hostname);
  if (isLoopbackHost(host)) return true;

  const ipv4 = parseIpv4Quad(host);
  if (ipv4) return isLanIpv4(ipv4[0], ipv4[1]);

  const embeddedV4 = extractEmbeddedIpv4(host);
  if (embeddedV4) return isLanIpv4(embeddedV4[0], embeddedV4[1]);

  // IPv6 literals must be ULA (fc00::/7); global IPv6 never falls through to single-label checks
  if (host.includes(':')) return /^f[cd][0-9a-f]{2}:/.test(host);

  return (
    !host.includes('.') ||
    host.endsWith('.local') ||
    host.endsWith('.lan') ||
    host.endsWith('.home') ||
    host.endsWith('.internal')
  );
}

function extractRawAuthorityHost(trimmed: string): string | null {
  const schemeMatch = RAW_SCHEME_RE.exec(trimmed);
  if (!schemeMatch) return null;
  const afterScheme = trimmed.slice(schemeMatch[0].length);
  if (!afterScheme.startsWith('//')) return null;
  const rest = afterScheme.slice(2);
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  if (authority.includes('\\') || authority.includes('@')) return null;
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    return closeIdx === -1 ? null : authority.slice(0, closeIdx + 1);
  }
  const colonIdx = authority.indexOf(':');
  return colonIdx === -1 ? authority : authority.slice(0, colonIdx);
}

function isObfuscatedIpHost(rawHost: string): boolean {
  const host = rawHost.replace(/\.+$/, '').toLowerCase();
  if (!host || (host.startsWith('[') && host.endsWith(']'))) return false;
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) return true;
  const parts = host.split('.');
  if (!parts.every((p) => /^(0x[0-9a-f]+|\d+)$/i.test(p))) return false;
  return (
    parts.length < 4 ||
    parts.some((p) => p.startsWith('0x') || (p.length > 1 && p.startsWith('0')))
  );
}

export function canonicalizeHttpUrl(rawUrl: string): CanonicalHttpUrlOutcome {
  if (typeof rawUrl !== 'string') {
    return failUrl('MALFORMED_URL', 'URL must be a string');
  }
  if (CONTROL_OR_INVISIBLE_RE.test(rawUrl)) {
    return failUrl(
      'MALFORMED_URL',
      'URL contains control or invisible characters',
    );
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return failUrl('EMPTY_URL', 'URL is empty');

  const schemeMatch = RAW_SCHEME_RE.exec(trimmed);
  if (!schemeMatch) {
    return failUrl('MALFORMED_URL', 'URL is missing a valid scheme');
  }

  const rawScheme = (schemeMatch[1] ?? '').toLowerCase();
  if (isPrivilegedScheme(rawScheme)) {
    return failUrl(
      'PRIVILEGED_SCHEME',
      `Privileged scheme "${rawScheme}:" is blocked`,
    );
  }
  if (rawScheme !== 'http' && rawScheme !== 'https') {
    return failUrl(
      'DISALLOWED_SCHEME',
      `Scheme "${rawScheme}:" is not allowed`,
    );
  }

  const afterScheme = trimmed.slice(schemeMatch[0].length);
  if (!afterScheme.startsWith('//')) {
    return failUrl(
      'MALFORMED_URL',
      'HTTP(S) URL must include "//" authority prefix',
    );
  }

  const rawAuthority = extractRawAuthorityHost(trimmed);
  if (rawAuthority === null || rawAuthority.length === 0) {
    const authSegment = afterScheme.slice(2).split(/[/?#]/, 1)[0] ?? '';
    return authSegment.includes('@')
      ? failUrl(
          'USERINFO_NOT_ALLOWED',
          'URLs containing username or password credentials are rejected',
        )
      : failUrl('MALFORMED_URL', 'Malformed URL authority');
  }
  if (isObfuscatedIpHost(rawAuthority)) {
    return failUrl(
      'OBFUSCATED_IP',
      `Obfuscated IP hostname "${rawAuthority}" is rejected`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return failUrl('MALFORMED_URL', 'Failed WHATWG URL parsing');
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return failUrl(
      'USERINFO_NOT_ALLOWED',
      'URLs containing username or password credentials are rejected',
    );
  }

  let strippedHost = parsed.hostname.replace(/\.+$/, '').toLowerCase();
  if (strippedHost === '[::]') {
    return failUrl('MALFORMED_URL', 'Unspecified IPv6 host "[::]" is rejected');
  }
  strippedHost = normalizeEmbeddedIpv4Host(strippedHost);
  if (
    !strippedHost ||
    strippedHost.startsWith('.') ||
    strippedHost.includes('..') ||
    strippedHost === '0.0.0.0'
  ) {
    return failUrl('MALFORMED_URL', 'URL has an invalid or empty hostname');
  }

  parsed.hostname = strippedHost;
  return {
    ok: true,
    canonicalUrl: parsed.href,
    origin: parsed.origin,
    protocol: parsed.protocol as 'http:' | 'https:',
    hostname: strippedHost,
    port: parsed.port,
    pathname: parsed.pathname,
    search: parsed.search,
    hash: parsed.hash,
  };
}

export function canonicalizeDomainPattern(rawDomain: string): string | null {
  if (typeof rawDomain !== 'string') return null;
  let candidate = rawDomain.trim();
  if (!candidate || CONTROL_OR_INVISIBLE_RE.test(candidate)) return null;
  if (candidate.startsWith('*.')) candidate = candidate.slice(2);
  if (candidate.includes('://')) {
    const parsedUrl = canonicalizeHttpUrl(candidate);
    return parsedUrl.ok ? parsedUrl.hostname : null;
  }
  if (/[/?#\\@]/.test(candidate)) return null;

  const stripped = candidate.replace(/\.+$/, '').toLowerCase();
  if (
    !stripped ||
    stripped.startsWith('.') ||
    stripped.includes('..') ||
    isObfuscatedIpHost(stripped)
  ) {
    return null;
  }

  try {
    const url = new URL(`https://${stripped}`);
    if (url.port !== '') return null;
    let normalized = url.hostname.replace(/\.+$/, '').toLowerCase();
    if (normalized === '[::]') return null;
    normalized = normalizeEmbeddedIpv4Host(normalized);
    return !normalized || normalized === '0.0.0.0' ? null : normalized;
  } catch {
    return null;
  }
}

export function matchesCanonicalDomain(
  normalizedHost: string,
  normalizedPattern: string,
): boolean {
  return (
    normalizedHost === normalizedPattern ||
    normalizedHost.endsWith(`.${normalizedPattern}`)
  );
}
