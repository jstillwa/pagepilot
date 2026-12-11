import {
  canonicalizeDomainPattern,
  canonicalizeHttpUrl,
  isAlwaysBlockedHost,
  isRestrictedBrowserStore,
  matchesCanonicalDomain,
  type UrlBlockReason,
} from '../net/url-kernel';

export type DomainBlockReason =
  | UrlBlockReason
  | 'RESTRICTED_BROWSER_STORE'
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

const DEFAULT_GUARDLIST_DOMAINS: readonly string[] = [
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

export function canonicalizeUrl(rawUrl: string): CanonicalizeOutcome {
  return canonicalizeHttpUrl(rawUrl);
}

export function canonicalizeDomain(rawDomain: string): string | null {
  return canonicalizeDomainPattern(rawDomain);
}

export function domainMatches(hostname: string, pattern: string): boolean {
  const normalizedHost = canonicalizeDomainPattern(hostname);
  const normalizedPattern = canonicalizeDomainPattern(pattern);
  if (!normalizedHost || !normalizedPattern) {
    return false;
  }
  return matchesCanonicalDomain(normalizedHost, normalizedPattern);
}

export function normalizeDomainList(entries: readonly string[] = []): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of entries) {
    const canonical = canonicalizeDomainPattern(entry);
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      result.push(canonical);
    }
  }
  return result;
}

function resolveGuardlist(
  config: DomainPolicyConfig,
  normalizedOverrides: readonly string[],
): string[] {
  if (config.includeDefaultGuardlist === false) {
    return [];
  }
  return DEFAULT_GUARDLIST_DOMAINS.filter(
    (guardDomain) =>
      !normalizedOverrides.some((override) =>
        matchesCanonicalDomain(guardDomain, override),
      ),
  );
}

export function getEffectiveGuardlist(
  config: DomainPolicyConfig = {},
): string[] {
  return resolveGuardlist(
    config,
    normalizeDomainList(config.guardlistOverrides),
  );
}

export function evaluateDomainPolicy(
  rawUrl: string,
  policy: DomainPolicyConfig = {},
): DomainPolicyDecision {
  const canonical = canonicalizeHttpUrl(rawUrl);
  if (!canonical.ok) {
    return {
      allowed: false,
      reason: canonical.reason,
      detail: canonical.detail,
    };
  }

  const { hostname, pathname, canonicalUrl, origin } = canonical;

  const restrictedStore = isRestrictedBrowserStore(hostname, pathname);
  if (restrictedStore) {
    return {
      allowed: false,
      reason: 'RESTRICTED_BROWSER_STORE',
      detail: `Restricted browser store surface "${restrictedStore}" is blocked`,
      matchedRule: restrictedStore,
      canonicalUrl,
      hostname,
      origin,
    };
  }

  const blocklist = normalizeDomainList(policy.blocklist);
  for (const blocked of blocklist) {
    if (matchesCanonicalDomain(hostname, blocked)) {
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

  // Cloud/link-local/brokered metadata & always-blocked hosts cannot be overridden
  if (isAlwaysBlockedHost(hostname)) {
    return {
      allowed: false,
      reason: 'GUARDLIST_BLOCKED',
      detail: `Hostname "${hostname}" is a blocked cloud metadata or link-local address`,
      matchedRule: hostname,
      canonicalUrl,
      hostname,
      origin,
    };
  }

  const overrides = normalizeDomainList(policy.guardlistOverrides);
  const isGuardlistOverridden = overrides.some((override) =>
    matchesCanonicalDomain(hostname, override),
  );
  if (!isGuardlistOverridden) {
    for (const guarded of resolveGuardlist(policy, overrides)) {
      if (matchesCanonicalDomain(hostname, guarded)) {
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
      matchesCanonicalDomain(hostname, allowed),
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
