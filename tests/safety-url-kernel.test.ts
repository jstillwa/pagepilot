import { describe, expect, it } from 'vitest';
import {
  isAlwaysBlockedHost,
  isLocalOrLanHost,
  isRestrictedBrowserStore,
} from '../src/net/url-kernel';

describe('url-kernel SSRF & browser store primitives', () => {
  it('blocks IPv4-mapped/compatible loopback, link-local, multicast, and cloud metadata hosts', () => {
    expect(isAlwaysBlockedHost('[::ffff:127.0.0.1]')).toBe(true);
    expect(isAlwaysBlockedHost('[::ffff:7f00:1]')).toBe(true);
    expect(isAlwaysBlockedHost('[::127.0.0.1]')).toBe(true);
    expect(isAlwaysBlockedHost('[::a9fe:a9fe]')).toBe(true);
    expect(isAlwaysBlockedHost('[fe80::1]')).toBe(true);
    expect(isAlwaysBlockedHost('[ff02::1]')).toBe(true);
    expect(isAlwaysBlockedHost('fd00:ec2::254')).toBe(true);
    expect(isAlwaysBlockedHost('169.254.170.2')).toBe(true);
    expect(isAlwaysBlockedHost('127.0.0.1')).toBe(false);
    expect(isAlwaysBlockedHost('127.0.0.2')).toBe(true);
  });

  it('distinguishes loopback/LAN/ULA hosts from global IPv6 and public hosts', () => {
    expect(isLocalOrLanHost('localhost')).toBe(true);
    expect(isLocalOrLanHost('127.0.0.1')).toBe(true);
    expect(isLocalOrLanHost('[::1]')).toBe(true);
    expect(isLocalOrLanHost('192.168.1.5')).toBe(true);
    expect(isLocalOrLanHost('10.0.0.1')).toBe(true);
    expect(isLocalOrLanHost('172.16.0.1')).toBe(true);
    expect(isLocalOrLanHost('[fd12:3456::1]')).toBe(true);
    expect(isLocalOrLanHost('[2001:db8::1]')).toBe(false);
    expect(isLocalOrLanHost('api.openai.com')).toBe(false);
  });

  it('detects restricted browser extension stores case-insensitively', () => {
    expect(isRestrictedBrowserStore('ChromeWebStore.Google.Com.', '/')).toBe(
      'chromewebstore.google.com',
    );
    expect(isRestrictedBrowserStore('addons.mozilla.org', '/en-US/')).toBe(
      'addons.mozilla.org',
    );
    expect(isRestrictedBrowserStore('chrome.google.com', '/WebStore/app')).toBe(
      'chrome.google.com/webstore',
    );
    expect(
      isRestrictedBrowserStore('microsoftedge.microsoft.com', '/ADDONS/x'),
    ).toBe('microsoftedge.microsoft.com/addons');
    expect(isRestrictedBrowserStore('chrome.google.com', '/search')).toBeNull();
  });
});
