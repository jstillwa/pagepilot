import { describe, expect, it } from 'vitest';
import {
  canonicalizeDomain,
  canonicalizeUrl,
  domainMatches,
  evaluateDomainPolicy,
} from '../src/safety/domain-policy';

describe('WS-5 domain-policy (INV-006)', () => {
  describe('URL canonicalization & bypass resistance', () => {
    it('strips trailing dots from hostnames', () => {
      const res = canonicalizeUrl('https://perplexity.ai./search?q=test');
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.hostname).toBe('perplexity.ai');
        expect(res.origin).toBe('https://perplexity.ai');
        expect(res.canonicalUrl).toBe('https://perplexity.ai/search?q=test');
      }

      const multiDot = canonicalizeUrl('https://EXAMPLE.COM.../path');
      expect(multiDot.ok).toBe(true);
      if (multiDot.ok) {
        expect(multiDot.hostname).toBe('example.com');
      }
    });

    it('normalizes Unicode domains to punycode ASCII', () => {
      const res = canonicalizeUrl('https://münchen.de./rathaus');
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.hostname).toBe('xn--mnchen-3ya.de');
        expect(res.canonicalUrl).toBe('https://xn--mnchen-3ya.de/rathaus');
      }

      // Cyrillic 'а' homograph in paypal
      const homograph = canonicalizeUrl('https://pаypal.com/signin');
      expect(homograph.ok).toBe(true);
      if (homograph.ok) {
        expect(homograph.hostname).toBe('xn--pypal-4ve.com');
        expect(homograph.hostname).not.toBe('paypal.com');
      }
    });

    it('rejects privileged and non-HTTP(S) schemes', () => {
      const privileged = [
        'chrome://settings',
        'edge://flags',
        'about:config',
        'about:blank',
        'chrome-extension://abcdefghijklmnop/popup.html',
        'moz-extension://1234-5678/sidepanel.html',
        'safari-extension://com.example/index.html',
        'file:///etc/passwd',
        'javascript:alert(document.cookie)',
        'JAVASCRIPT:void(0)',
        'data:text/html,<script>alert(1)</script>',
        'vbscript:msgbox(1)',
        'blob:https://example.com/550e8400-e29b-41d4-a716-446655440000',
        'view-source:https://example.com',
      ];

      for (const url of privileged) {
        const res = canonicalizeUrl(url);
        expect(res.ok, `expected rejection for ${url}`).toBe(false);
        if (!res.ok) {
          expect(res.reason).toBe('PRIVILEGED_SCHEME');
        }
      }

      const ftp = canonicalizeUrl('ftp://files.example.com/archive.tar.gz');
      expect(ftp.ok).toBe(false);
      if (!ftp.ok) {
        expect(ftp.reason).toBe('DISALLOWED_SCHEME');
      }
    });

    it('rejects control characters, invisible chars, userinfo, and backslash tricks', () => {
      const tricky = [
        'java\tscript:alert(1)',
        'https://example.com/\n',
        'https://example\u200b.com/',
        'https://trusted.com@evil.com/login',
        'https://user:pass@example.com/',
        'https://@evil.com/',
        'https:\\\\evil.com',
        'https://good.com\\@evil.com',
        'https://0.0.0.0/',
        'https://.../',
      ];

      for (const url of tricky) {
        const res = evaluateDomainPolicy(url);
        expect(res.allowed, `expected block for ${url}`).toBe(false);
      }
    });

    it('rejects hex, octal, integer, and shorthand obfuscated IP tricks', () => {
      const obfuscated = [
        'http://0x7f000001/',
        'http://0x7f.0.0.1/',
        'http://0177.0.0.1/',
        'http://2130706433/',
        'http://127.1/',
        'http://127.0.1/',
      ];

      for (const url of obfuscated) {
        const res = canonicalizeUrl(url);
        expect(res.ok, `expected obfuscated IP rejection for ${url}`).toBe(
          false,
        );
        if (!res.ok) {
          expect(res.reason).toBe('OBFUSCATED_IP');
        }
      }

      // Standard dotted-decimal local loopback remains valid when permitted
      const local = canonicalizeUrl('http://127.0.0.1:11434/v1');
      expect(local.ok).toBe(true);
    });

    it('normalizes IPv4-mapped/compatible IPv6 and rejects unspecified IPv6 [::]', () => {
      const unspecified = canonicalizeUrl('http://[::]/');
      expect(unspecified.ok).toBe(false);
      if (!unspecified.ok) {
        expect(unspecified.reason).toBe('MALFORMED_URL');
      }

      const mappedZero = canonicalizeUrl('http://[::ffff:0.0.0.0]/');
      expect(mappedZero.ok).toBe(false);
      if (!mappedZero.ok) {
        expect(mappedZero.reason).toBe('MALFORMED_URL');
      }

      const mappedMetadata = evaluateDomainPolicy(
        'http://[::ffff:169.254.169.254]/latest/meta-data/',
      );
      expect(mappedMetadata.allowed).toBe(false);
      expect(mappedMetadata.reason).toBe('GUARDLIST_BLOCKED');

      const mappedHexMetadata = evaluateDomainPolicy(
        'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
      );
      expect(mappedHexMetadata.allowed).toBe(false);
      expect(mappedHexMetadata.reason).toBe('GUARDLIST_BLOCKED');

      const compatMetadata = evaluateDomainPolicy(
        'http://[::169.254.169.254]/latest/meta-data/',
      );
      expect(compatMetadata.allowed).toBe(false);
      expect(compatMetadata.reason).toBe('GUARDLIST_BLOCKED');
    });
  });

  describe('allowlist, blocklist, and default guardlist', () => {
    it('blocks trailing-dot bypass against blocklist and allows canonical match against allowlist', () => {
      const policy = { allowlist: ['perplexity.ai'] };
      expect(
        evaluateDomainPolicy('https://perplexity.ai./search?q=hi', policy)
          .allowed,
      ).toBe(true);
      expect(
        evaluateDomainPolicy('https://docs.perplexity.ai/', policy).allowed,
      ).toBe(true);
      expect(
        evaluateDomainPolicy('https://evil-perplexity.ai/', policy).allowed,
      ).toBe(false);
    });

    it('matches punycode and Unicode domain rules consistently', () => {
      expect(canonicalizeDomain('MÜNCHEN.DE.')).toBe('xn--mnchen-3ya.de');
      expect(domainMatches('sub.xn--mnchen-3ya.de.', 'münchen.de')).toBe(true);

      const blocked = evaluateDomainPolicy('https://pаypal.com/login', {
        blocklist: ['pаypal.com'],
      });
      expect(blocked.allowed).toBe(false);
      expect(blocked.reason).toBe('BLOCKED_BY_POLICY');
    });

    it('blocks default banking, password-manager, IdP, and metadata guardlist domains', () => {
      const guardedUrls = [
        'https://www.chase.com/personal/checking',
        'https://chase.com./',
        'https://my.1password.com/signin',
        'https://vault.bitwarden.com/',
        'https://accounts.google.com/o/oauth2/v2/auth',
        'https://login.microsoftonline.com/common/oauth2',
        'https://acme.okta.com/',
        'http://169.254.169.254/latest/meta-data/',
        'http://metadata.google.internal/computeMetadata/v1/',
      ];

      for (const url of guardedUrls) {
        const res = evaluateDomainPolicy(url);
        expect(res.allowed, `expected guardlist block for ${url}`).toBe(false);
        expect(res.reason).toBe('GUARDLIST_BLOCKED');
      }

      // Non-matching domain substring must not trigger false positive
      expect(evaluateDomainPolicy('https://notchase.com/').allowed).toBe(true);
    });

    it('honors guardlistOverrides while keeping explicit blocklist supreme', () => {
      const decision = evaluateDomainPolicy('https://sub.chase.com/portal', {
        guardlistOverrides: ['sub.chase.com'],
      });
      expect(decision.allowed).toBe(true);

      const overriddenAndBlocked = evaluateDomainPolicy(
        'https://sub.chase.com/portal',
        {
          allowlist: ['chase.com'],
          guardlistOverrides: ['chase.com'],
          blocklist: ['sub.chase.com'],
        },
      );
      expect(overriddenAndBlocked.allowed).toBe(false);
      expect(overriddenAndBlocked.reason).toBe('BLOCKED_BY_POLICY');
    });

    it('blocks restricted browser extension store surfaces regardless of allowlist and case', () => {
      const storeUrls = [
        'https://chromewebstore.google.com/detail/example',
        'https://addons.mozilla.org/en-US/firefox/',
        'https://Chrome.Google.Com./WebStore/category/extensions',
        'https://microsoftedge.microsoft.com/Addons/detail/abc',
      ];
      for (const url of storeUrls) {
        const res = evaluateDomainPolicy(url, {
          allowlist: [
            'chromewebstore.google.com',
            'addons.mozilla.org',
            'chrome.google.com',
            'microsoftedge.microsoft.com',
          ],
        });
        expect(res.allowed, `expected store block for ${url}`).toBe(false);
        expect(res.reason).toBe('RESTRICTED_BROWSER_STORE');
      }
      expect(
        evaluateDomainPolicy('https://chrome.google.com/search?q=ok').allowed,
      ).toBe(true);
    });

    it('blocks all cloud metadata and link-local hosts non-overridably regardless of guardlistOverrides or allowlist', () => {
      const metadataUrls = [
        'http://169.254.169.254/latest/meta-data/',
        'http://169.254.170.2/v2/credentials',
        'http://metadata.google.internal/computeMetadata/v1/',
        'http://metadata.goog/computeMetadata/v1/',
        'http://sub.metadata.goog/v1',
        'http://[fd00:ec2::254]/latest/meta-data/',
        'http://[::ffff:169.254.170.2]/v2/credentials',
        'http://[fe80::1]/',
      ];
      for (const url of metadataUrls) {
        const defaultDecision = evaluateDomainPolicy(url);
        expect(defaultDecision.allowed, `default block for ${url}`).toBe(false);
        expect(defaultDecision.reason).toBe('GUARDLIST_BLOCKED');

        const overrideAttempt = evaluateDomainPolicy(url, {
          includeDefaultGuardlist: false,
          guardlistOverrides: [
            '169.254.169.254',
            '169.254.170.2',
            'metadata.google.internal',
            'metadata.goog',
            '[fd00:ec2::254]',
          ],
          allowlist: [
            '169.254.169.254',
            '169.254.170.2',
            'metadata.google.internal',
            'metadata.goog',
            '[fd00:ec2::254]',
          ],
        });
        expect(
          overrideAttempt.allowed,
          `non-overridable block for ${url}`,
        ).toBe(false);
        expect(overrideAttempt.reason).toBe('GUARDLIST_BLOCKED');
      }
    });
  });
});
