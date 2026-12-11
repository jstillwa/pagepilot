import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'preact/hooks';
import { type Browser, browser } from 'wxt/browser';
import type { HostPermissionManager } from '../../../src/permissions/host-permissions';
import {
  type DomainPolicyConfig,
  evaluateDomainPolicy,
} from '../../../src/safety/domain-policy';
import { redactText } from '../../../src/safety/redactor';
import { safeListen } from '../../../src/shared/browser-events';
import { getErrorMessage } from '../../../src/shared/errors';

export interface ActiveTabSummary {
  readonly id: number;
  readonly url: string;
  readonly title: string;
  readonly incognito: boolean;
}

function isExtensionUrl(url: string | undefined): boolean {
  if (!url) return false;
  return (
    url.startsWith('chrome-extension://') ||
    url.startsWith('moz-extension://') ||
    url.startsWith('extension://')
  );
}

export function isHttpUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /^https?:\/\//i.test(url);
}

export function formatTabHost(url: string, title: string): string {
  if (!url) return title || 'New Tab';
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.host || title || url;
    }
    return `${parsed.protocol}//`;
  } catch {
    return title || url;
  }
}

export function useActiveTab(
  hostPermissions: HostPermissionManager,
  domainPolicy: DomainPolicyConfig,
) {
  const [activeTab, setActiveTab] = useState<ActiveTabSummary | null>(null);
  const [hasSitePermission, setHasSitePermission] = useState(false);
  const [hasAllUrls, setHasAllUrls] = useState(false);
  const [permissionNotice, setPermissionNotice] = useState<string | null>(null);

  const activeTabRef = useRef<ActiveTabSummary | null>(null);
  const permSeqRef = useRef(0);

  const refreshTabPermission = useCallback(
    async (tab: ActiveTabSummary | null) => {
      const seq = ++permSeqRef.current;
      if (!tab || !isHttpUrl(tab.url)) {
        setHasSitePermission(false);
        return;
      }
      try {
        const granted = await hostPermissions.hasUrlPermission(tab.url);
        if (permSeqRef.current === seq) {
          setHasSitePermission(granted);
        }
      } catch {
        if (permSeqRef.current === seq) {
          setHasSitePermission(false);
        }
      }
    },
    [hostPermissions],
  );

  const refreshGlobalPermissions = useCallback(async () => {
    try {
      const allUrls = await hostPermissions.hasAllUrlsPermission();
      setHasAllUrls(allUrls);
    } catch {
      setHasAllUrls(false);
    }
    if (activeTabRef.current !== null) {
      await refreshTabPermission(activeTabRef.current);
    }
  }, [hostPermissions, refreshTabPermission]);

  const applyTabObject = useCallback(
    async (tab: Browser.tabs.Tab | undefined) => {
      if (!tab || tab.id === undefined || isExtensionUrl(tab.url)) {
        return;
      }
      const next: ActiveTabSummary = {
        id: tab.id,
        url: tab.url ?? '',
        title: tab.title ?? '',
        incognito: Boolean(tab.incognito),
      };
      activeTabRef.current = next;
      setActiveTab(next);
      await refreshTabPermission(next);
    },
    [refreshTabPermission],
  );

  const clearActiveTab = useCallback(() => {
    ++permSeqRef.current;
    activeTabRef.current = null;
    setActiveTab(null);
    setHasSitePermission(false);
  }, []);

  const resolveActiveTab = useCallback(async () => {
    try {
      const currentTabs = await browser.tabs.query({
        active: true,
        currentWindow: true,
      });
      const currentCandidate = currentTabs.find(
        (t) => t.id !== undefined && !isExtensionUrl(t.url),
      );
      if (currentCandidate) {
        await applyTabObject(currentCandidate);
        return;
      }

      const allActive = await browser.tabs.query({ active: true });
      const fallback =
        allActive.find((t) => isHttpUrl(t.url)) ??
        allActive.find((t) => t.id !== undefined && !isExtensionUrl(t.url));
      if (fallback) {
        await applyTabObject(fallback);
      } else {
        clearActiveTab();
      }
    } catch {
      clearActiveTab();
    }
  }, [applyTabObject, clearActiveTab]);

  const requestSitePermission = useCallback(async () => {
    const tab = activeTabRef.current;
    if (!tab || !isHttpUrl(tab.url)) return;
    const seq = ++permSeqRef.current;
    try {
      const result = await hostPermissions.requestUrlPermission(tab.url);
      if (permSeqRef.current !== seq) return;
      setHasSitePermission(result.granted);
      if (result.granted) {
        setPermissionNotice(null);
      } else if (result.error) {
        setPermissionNotice(result.error);
      }
    } catch (err) {
      if (permSeqRef.current === seq) {
        setPermissionNotice(redactText(getErrorMessage(err)));
      }
    }
  }, [hostPermissions]);

  useEffect(() => {
    const disposers = [
      safeListen(browser.tabs?.onActivated, (activeInfo) => {
        void browser.tabs
          .get(activeInfo.tabId)
          .then((tab) => applyTabObject(tab))
          .catch(() => {});
      }),
      safeListen(browser.tabs?.onUpdated, (tabId, _changeInfo, tab) => {
        if (activeTabRef.current?.id === tabId) {
          void applyTabObject(tab);
        }
      }),
      safeListen(browser.tabs?.onRemoved, (tabId) => {
        if (activeTabRef.current?.id === tabId) {
          void resolveActiveTab();
        }
      }),
    ];

    let disposePerm = () => {};
    try {
      disposePerm = hostPermissions.onPermissionsRemoved((removed) => {
        setPermissionNotice(
          `Permission revoked for ${removed.origins.join(', ') || 'site'}. Re-grant access before running.`,
        );
        void refreshGlobalPermissions();
      });
    } catch {
      // Ignore in test environments where permissions.onRemoved is not mocked.
    }

    return () => {
      for (const dispose of disposers) {
        dispose();
      }
      try {
        disposePerm();
      } catch {
        // Ignore cleanup errors when unmocked.
      }
    };
  }, [
    applyTabObject,
    resolveActiveTab,
    hostPermissions,
    refreshGlobalPermissions,
  ]);

  const dismissPermissionNotice = useCallback(() => {
    setPermissionNotice(null);
  }, []);

  useEffect(() => {
    void refreshGlobalPermissions();
    void resolveActiveTab();
  }, [refreshGlobalPermissions, resolveActiveTab]);

  const domainDecision = useMemo(() => {
    const url = activeTab?.url;
    return !url || url === 'about:blank'
      ? null
      : evaluateDomainPolicy(url, domainPolicy);
  }, [activeTab?.url, domainPolicy]);

  return {
    activeTab,
    domainDecision,
    hasSitePermission,
    hasAllUrls,
    permissionNotice,
    dismissPermissionNotice,
    refreshGlobalPermissions,
    requestSitePermission,
  };
}
