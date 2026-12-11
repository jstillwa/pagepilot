import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'preact/hooks';
import { type Browser, browser } from 'wxt/browser';
import {
  AgentCredentialError,
  AgentDomainBlockedError,
  AgentOrchestrator,
  type HitlDecision,
  type HitlRequest,
  type OrchestratorEvent,
} from '../../src/agent/orchestrator';
import {
  AgentSessionStore,
  type CheckpointToolReceipt,
  type SessionCheckpoint,
} from '../../src/agent/session-store';
import type { AgentMode, CompiledToolName } from '../../src/driver/types';
import {
  type MockScript,
  OLLAMA_403_REMEDIATION_HINT,
} from '../../src/llm/types';
import { HostPermissionManager } from '../../src/permissions/host-permissions';
import { getProviderProfile } from '../../src/providers/registry';
import { evaluateDomainPolicy } from '../../src/safety/domain-policy';
import {
  VaultLockedError,
  type VaultStatus,
  VaultStore,
  VaultUninitializedError,
} from '../../src/vault/vault-store';
import { ActionReceiptCard } from './components/ActionReceiptCard';
import { HitlCard } from './components/HitlCard';
import { ProminentDisclosure } from './components/ProminentDisclosure';
import { SafeMarkdown } from './components/SafeMarkdown';
import { SettingsDrawer } from './components/SettingsDrawer';
import {
  getDefaultUiSettings,
  loadDisclosureAccepted,
  loadMockScriptOverride,
  loadUiSettings,
  type SidePanelUiSettings,
  saveDisclosureAccepted,
  saveMockScriptOverride,
  saveUiSettings,
} from './storage';

type TranscriptItem =
  | { kind: 'user'; id: string; text: string }
  | {
      kind: 'assistant';
      id: string;
      turn: number;
      text: string;
      reasoning: string;
      streaming: boolean;
    }
  | {
      kind: 'tool_pending';
      id: string;
      toolCallId: string;
      tool: CompiledToolName;
      tabId?: number;
    }
  | { kind: 'receipt'; id: string; receipt: CheckpointToolReceipt }
  | {
      kind: 'hitl';
      id: string;
      request: HitlRequest;
      resolution?: HitlDecision;
    }
  | {
      kind: 'notice';
      id: string;
      tone: 'info' | 'warn' | 'err';
      text: string;
      detail?: string;
    };

export interface ActiveTabSummary {
  readonly id: number;
  readonly url: string;
  readonly title: string;
  readonly incognito: boolean;
}

export interface AppProps {
  orchestrator?: AgentOrchestrator;
  vaultStore?: VaultStore;
  sessionStore?: AgentSessionStore;
  hostPermissions?: HostPermissionManager;
  initialDisclosureAccepted?: boolean;
}

function isExtensionUrl(url: string | undefined): boolean {
  if (!url) return false;
  return (
    url.startsWith('chrome-extension://') ||
    url.startsWith('moz-extension://') ||
    url.startsWith('extension://')
  );
}

function isHttpUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /^https?:\/\//i.test(url);
}

function formatTabHost(url: string, title: string): string {
  if (!url) return title || 'New Tab';
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.host || title || url;
    }
    return `${parsed.protocol}//` || title || url;
  } catch {
    return title || url;
  }
}

function getQueryTabId(): number | null {
  try {
    const params = new URLSearchParams(window.location.search);
    const raw = params.get('tabId');
    if (!raw) return null;
    const parsed = Number.parseInt(raw, 10);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
  } catch {
    return null;
  }
}

function createItemId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function App({
  orchestrator: injectedOrchestrator,
  vaultStore: injectedVaultStore,
  sessionStore: injectedSessionStore,
  hostPermissions: injectedHostPermissions,
  initialDisclosureAccepted,
}: AppProps) {
  const vaultStore = useMemo(
    () => injectedVaultStore ?? new VaultStore(),
    [injectedVaultStore],
  );
  const sessionStore = useMemo(
    () => injectedSessionStore ?? new AgentSessionStore(),
    [injectedSessionStore],
  );
  const hostPermissions = useMemo(
    () => injectedHostPermissions ?? new HostPermissionManager(),
    [injectedHostPermissions],
  );
  const orchestrator = useMemo(
    () =>
      injectedOrchestrator ??
      new AgentOrchestrator({
        vaultStore,
        sessionStore,
      }),
    [injectedOrchestrator, vaultStore, sessionStore],
  );

  const [disclosureAccepted, setDisclosureAccepted] = useState<boolean>(
    initialDisclosureAccepted ?? false,
  );
  const [disclosureBusy, setDisclosureBusy] = useState(false);
  const disclosureUserAcceptedRef = useRef(false);

  const [mode, setMode] = useState<AgentMode>('read');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] =
    useState<SidePanelUiSettings>(getDefaultUiSettings);
  const [vaultStatus, setVaultStatus] = useState<VaultStatus | null>(null);
  const [hasAllUrls, setHasAllUrls] = useState(false);

  const [activeTab, setActiveTab] = useState<ActiveTabSummary | null>(null);
  const [hasSitePermission, setHasSitePermission] = useState<boolean>(false);
  const [permissionNotice, setPermissionNotice] = useState<string | null>(null);

  const [goalInput, setGoalInput] = useState('');
  const [isRunning, setIsRunning] = useState(false);
  const [transcript, setTranscript] = useState<TranscriptItem[]>([]);
  const [resumableCheckpoint, setResumableCheckpoint] =
    useState<SessionCheckpoint | null>(null);
  const [mockScriptText, setMockScriptText] = useState('');
  const [mockScriptOverride, setMockScriptOverride] = useState<
    MockScript | undefined
  >(undefined);

  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const activeTabIdRef = useRef<number | null>(null);
  activeTabIdRef.current = activeTab?.id ?? null;
  const stopRequestedRef = useRef(false);

  const refreshVaultStatus = useCallback(async () => {
    try {
      const status = await vaultStore.getStatus();
      setVaultStatus(status);
    } catch {
      setVaultStatus(null);
    }
  }, [vaultStore]);

  const refreshTabPermission = useCallback(
    async (tab: ActiveTabSummary | null) => {
      if (!tab || !isHttpUrl(tab.url)) {
        setHasSitePermission(false);
        return;
      }
      try {
        const granted = await hostPermissions.hasUrlPermission(tab.url);
        setHasSitePermission(granted);
      } catch {
        setHasSitePermission(false);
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
    if (activeTabIdRef.current !== null && activeTab) {
      await refreshTabPermission(activeTab);
    }
  }, [hostPermissions, activeTab, refreshTabPermission]);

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
      setActiveTab(next);
      await refreshTabPermission(next);
    },
    [refreshTabPermission],
  );

  const resolveActiveTab = useCallback(async () => {
    try {
      const queryTabId = getQueryTabId();
      if (queryTabId !== null) {
        try {
          const explicit = await browser.tabs.get(queryTabId);
          if (explicit && !isExtensionUrl(explicit.url)) {
            await applyTabObject(explicit);
            return;
          }
        } catch {
          // Fall through to standard active tab resolution.
        }
      }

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
        setActiveTab(null);
        setHasSitePermission(false);
      }
    } catch {
      setActiveTab(null);
      setHasSitePermission(false);
    }
  }, [applyTabObject]);

  // Initial bootstrap: disclosure, settings, vault status, active tab, checkpoints
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [accepted, loadedSettings, allUrls, mockOverride, checkpoints] =
        await Promise.all([
          initialDisclosureAccepted !== undefined
            ? Promise.resolve(initialDisclosureAccepted)
            : loadDisclosureAccepted(),
          loadUiSettings(),
          hostPermissions.hasAllUrlsPermission().catch(() => false),
          loadMockScriptOverride(),
          sessionStore.listCheckpoints().catch(() => [] as SessionCheckpoint[]),
        ]);

      if (cancelled) return;
      if (!disclosureUserAcceptedRef.current) {
        setDisclosureAccepted(accepted);
      }
      setSettings(loadedSettings);
      setHasAllUrls(allUrls);
      if (mockOverride) {
        setMockScriptOverride(mockOverride);
        setMockScriptText(JSON.stringify(mockOverride, null, 2));
      }

      const latestResumable = checkpoints.find(
        (cp) =>
          !cp.hasIncognitoTab &&
          (cp.status === 'running' ||
            cp.status === 'paused' ||
            cp.status === 'awaiting_confirmation' ||
            cp.status === 'awaiting_takeover' ||
            cp.status === 'awaiting_user_input'),
      );
      setResumableCheckpoint(latestResumable ?? null);

      await refreshVaultStatus();
      await resolveActiveTab();
    })();
    return () => {
      cancelled = true;
    };
  }, [
    initialDisclosureAccepted,
    hostPermissions,
    sessionStore,
    refreshVaultStatus,
    resolveActiveTab,
  ]);

  // React to browser.tabs.onActivated / onUpdated / onRemoved & permissions.onRemoved
  useEffect(() => {
    const onActivated = (activeInfo: Browser.tabs.OnActivatedInfo) => {
      void browser.tabs
        .get(activeInfo.tabId)
        .then((tab) => {
          if (tab && !isExtensionUrl(tab.url)) {
            return applyTabObject(tab);
          }
          return undefined;
        })
        .catch(() => {});
    };

    const onUpdated = (
      tabId: number,
      _changeInfo: Browser.tabs.OnUpdatedInfo,
      tab: Browser.tabs.Tab,
    ) => {
      if (activeTabIdRef.current === tabId && !isExtensionUrl(tab.url)) {
        void applyTabObject(tab);
      }
    };

    const onRemoved = (tabId: number) => {
      if (activeTabIdRef.current === tabId) {
        void resolveActiveTab();
      }
    };

    try {
      browser.tabs?.onActivated?.addListener(onActivated);
    } catch {
      // Ignore in test environments where tabs.onActivated is not mocked.
    }
    try {
      browser.tabs?.onUpdated?.addListener(onUpdated);
    } catch {
      // Ignore in test environments where tabs.onUpdated is not mocked.
    }
    try {
      browser.tabs?.onRemoved?.addListener(onRemoved);
    } catch {
      // Ignore in test environments where tabs.onRemoved is not mocked.
    }

    let disposePermListener: () => void = () => {};
    try {
      disposePermListener = hostPermissions.onPermissionsRemoved((removed) => {
        setPermissionNotice(
          `Permission revoked for ${removed.origins.join(', ') || 'site'}. Re-grant access before running.`,
        );
        void refreshGlobalPermissions();
      });
    } catch {
      // Ignore in test environments where permissions.onRemoved is not mocked.
    }

    return () => {
      try {
        browser.tabs?.onActivated?.removeListener(onActivated);
      } catch {
        // Ignore cleanup errors when unmocked.
      }
      try {
        browser.tabs?.onUpdated?.removeListener(onUpdated);
      } catch {
        // Ignore cleanup errors when unmocked.
      }
      try {
        browser.tabs?.onRemoved?.removeListener(onRemoved);
      } catch {
        // Ignore cleanup errors when unmocked.
      }
      try {
        disposePermListener();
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

  // Subscribe to AgentOrchestrator events
  useEffect(() => {
    const handleEvent = (event: OrchestratorEvent) => {
      if (event.type === 'run_started' && stopRequestedRef.current) {
        orchestrator.stop('Stopped by user');
      }
      setTranscript((prev) => {
        switch (event.type) {
          case 'run_started':
            if (event.resumed) {
              return [
                ...prev,
                {
                  kind: 'notice',
                  id: createItemId('notice'),
                  tone: 'info',
                  text: `Resumed session ${event.sessionId} in ${event.mode} mode.`,
                },
              ];
            }
            return prev;

          case 'text_delta': {
            const last = prev.at(-1);
            if (last && last.kind === 'assistant' && last.turn === event.turn) {
              const updated = [...prev];
              updated[updated.length - 1] = {
                ...last,
                text: last.text + event.text,
                streaming: true,
              };
              return updated;
            }
            return [
              ...prev,
              {
                kind: 'assistant',
                id: createItemId('asst'),
                turn: event.turn,
                text: event.text,
                reasoning: '',
                streaming: true,
              },
            ];
          }

          case 'reasoning_delta': {
            const last = prev.at(-1);
            if (last && last.kind === 'assistant' && last.turn === event.turn) {
              const updated = [...prev];
              updated[updated.length - 1] = {
                ...last,
                reasoning: last.reasoning + event.text,
                streaming: true,
              };
              return updated;
            }
            return [
              ...prev,
              {
                kind: 'assistant',
                id: createItemId('asst'),
                turn: event.turn,
                text: '',
                reasoning: event.text,
                streaming: true,
              },
            ];
          }

          case 'tool_execution_start':
            return [
              ...prev,
              {
                kind: 'tool_pending',
                id: createItemId('pending'),
                toolCallId: event.toolCallId,
                tool: event.tool,
                tabId: event.tabId,
              },
            ];

          case 'tool_execution_done': {
            const next = prev.filter(
              (item) =>
                !(
                  item.kind === 'tool_pending' &&
                  item.toolCallId === event.receipt.id
                ),
            );
            next.push({
              kind: 'receipt',
              id: createItemId('rcpt'),
              receipt: event.receipt,
            });
            return next;
          }

          case 'hitl_required':
            return [
              ...prev,
              {
                kind: 'hitl',
                id: createItemId('hitl'),
                request: event.request,
              },
            ];

          case 'hitl_resolved':
            return prev.map((item) =>
              item.kind === 'hitl' && item.request.id === event.requestId
                ? { ...item, resolution: event.decision }
                : item,
            );

          case 'toctou_abort':
            return [
              ...prev,
              {
                kind: 'notice',
                id: createItemId('toctou'),
                tone: 'err',
                text: `Safety Abort (TOCTOU): ${event.reason}`,
                detail: event.changes.join('; '),
              },
            ];

          case 'circuit_breaker':
            return [
              ...prev,
              {
                kind: 'notice',
                id: createItemId('breaker'),
                tone: 'warn',
                text: event.detail,
              },
            ];

          case 'blocked_navigation':
            return [
              ...prev,
              {
                kind: 'notice',
                id: createItemId('dnr'),
                tone: 'warn',
                text: `Navigation blocked by domain policy: ${event.event.url}`,
              },
            ];

          case 'turn_completed':
            return prev.map((item) =>
              item.kind === 'assistant' && item.turn === event.turn
                ? { ...item, streaming: false }
                : item,
            );

          case 'run_completed':
            return prev.map((item) =>
              item.kind === 'assistant' ? { ...item, streaming: false } : item,
            );

          case 'run_aborted': {
            const finalized = prev.map((item) =>
              item.kind === 'assistant' ? { ...item, streaming: false } : item,
            );
            finalized.push({
              kind: 'notice',
              id: createItemId('abort'),
              tone: 'warn',
              text: `Run stopped (${event.stopReason}): ${event.detail}`,
            });
            return finalized;
          }

          case 'run_error': {
            const finalized = prev.map((item) =>
              item.kind === 'assistant' ? { ...item, streaming: false } : item,
            );
            const showOllamaHint =
              /403|access denied/i.test(event.error) &&
              getProviderProfile(settings.providerId).isLocal;
            finalized.push({
              kind: 'notice',
              id: createItemId('err'),
              tone: 'err',
              text: event.error,
              ...(showOllamaHint
                ? { detail: OLLAMA_403_REMEDIATION_HINT }
                : {}),
            });
            return finalized;
          }

          default:
            return prev;
        }
      });
    };

    return orchestrator.subscribe(handleEvent);
  }, [orchestrator, settings.providerId]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView?.({ behavior: 'smooth' });
  }, [transcript.length]);

  const domainDecision = useMemo(() => {
    if (!activeTab?.url || activeTab.url === 'about:blank') {
      return null;
    }
    return evaluateDomainPolicy(activeTab.url, settings.domainPolicy);
  }, [activeTab?.url, settings.domainPolicy]);

  const handleAcceptDisclosure = async () => {
    disclosureUserAcceptedRef.current = true;
    setDisclosureBusy(true);
    try {
      await saveDisclosureAccepted(true);
      setDisclosureAccepted(true);
    } finally {
      setDisclosureBusy(false);
    }
  };

  const handleModeChange = async (nextMode: AgentMode) => {
    setMode(nextMode);
    if (isRunning) {
      await orchestrator.setMode(nextMode);
    }
  };

  const handleRequestSitePermission = async () => {
    if (!activeTab || !isHttpUrl(activeTab.url)) return;
    const result = await hostPermissions.requestUrlPermission(activeTab.url);
    setHasSitePermission(result.granted);
    if (result.granted) {
      setPermissionNotice(null);
    } else if (result.error) {
      setPermissionNotice(result.error);
    }
  };

  const handleStopRun = () => {
    stopRequestedRef.current = true;
    orchestrator.stop('Stopped by user');
  };

  const handleStartRun = async () => {
    const goal = goalInput.trim();
    if (!goal || isRunning) return;

    if (!activeTab) {
      setTranscript((prev) => [
        ...prev,
        {
          kind: 'notice',
          id: createItemId('err'),
          tone: 'err',
          text: 'No active browser tab is available to inspect.',
        },
      ]);
      return;
    }

    if (domainDecision && !domainDecision.allowed) {
      setTranscript((prev) => [
        ...prev,
        {
          kind: 'notice',
          id: createItemId('err'),
          tone: 'err',
          text:
            domainDecision.detail ?? 'Current tab is blocked by domain policy.',
        },
      ]);
      return;
    }

    stopRequestedRef.current = false;
    setGoalInput('');
    setIsRunning(true);
    setResumableCheckpoint(null);
    setTranscript((prev) => [
      ...prev,
      { kind: 'user', id: createItemId('user'), text: goal },
    ]);

    try {
      const effectiveMockScript =
        settings.providerId === 'mock'
          ? ((await loadMockScriptOverride()) ?? mockScriptOverride)
          : undefined;

      if (stopRequestedRef.current) {
        setTranscript((prev) => [
          ...prev,
          {
            kind: 'notice',
            id: createItemId('abort'),
            tone: 'warn',
            text: 'Run stopped (USER_ABORTED): Stopped by user.',
          },
        ]);
        return;
      }

      await orchestrator.run({
        goal,
        tabId: activeTab.id,
        mode,
        providerId: settings.providerId,
        model: settings.model,
        customBaseUrl: settings.customBaseUrl || undefined,
        domainPolicy: settings.domainPolicy,
        maxTurns: settings.maxTurns,
        ...(effectiveMockScript ? { mockScript: effectiveMockScript } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      let detail: string | undefined;
      if (
        err instanceof VaultLockedError ||
        err instanceof VaultUninitializedError ||
        err instanceof AgentCredentialError
      ) {
        detail =
          'Open Settings & Key Vault to configure or unlock credentials.';
      } else if (err instanceof AgentDomainBlockedError) {
        detail = err.decision.detail;
      }
      setTranscript((prev) => [
        ...prev,
        {
          kind: 'notice',
          id: createItemId('err'),
          tone: 'err',
          text: message,
          detail,
        },
      ]);
    } finally {
      setIsRunning(false);
    }
  };

  const handleResumeCheckpoint = async () => {
    if (!resumableCheckpoint || isRunning) return;
    setIsRunning(true);
    const cp = resumableCheckpoint;
    setResumableCheckpoint(null);
    try {
      await orchestrator.resume({
        sessionId: cp.sessionId,
        mode,
        providerId: settings.providerId,
        model: settings.model,
        customBaseUrl: settings.customBaseUrl || undefined,
        domainPolicy: settings.domainPolicy,
        maxTurns: settings.maxTurns,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setTranscript((prev) => [
        ...prev,
        {
          kind: 'notice',
          id: createItemId('err'),
          tone: 'err',
          text: `Failed to resume session: ${message}`,
        },
      ]);
    } finally {
      setIsRunning(false);
    }
  };

  const handleHitlResolve = (requestId: string, decision: HitlDecision) => {
    orchestrator.submitHitlDecision(requestId, decision);
  };

  if (!disclosureAccepted) {
    return (
      <main className="panel-root">
        <ProminentDisclosure
          onAccept={() => void handleAcceptDisclosure()}
          busy={disclosureBusy}
        />
      </main>
    );
  }

  const activeProfile = getProviderProfile(settings.providerId);
  const tabHost = activeTab
    ? formatTabHost(activeTab.url, activeTab.title)
    : 'No active tab';

  const vaultLabel = !vaultStatus
    ? 'Vault'
    : vaultStatus.mode === 'convenience'
      ? 'Unencrypted'
      : vaultStatus.mode === 'session'
        ? 'Session RAM'
        : vaultStatus.locked
          ? 'Locked'
          : 'Unlocked';

  return (
    <main className="panel-root">
      <header className="top-bar">
        <div className="top-bar-row">
          <h1 className="brand-title">BYOK Browser Agent (Alpha)</h1>
          <div className="top-bar-actions">
            {isRunning ? (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={handleStopRun}
                data-testid="stop-run-btn"
              >
                Stop
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setSettingsOpen(true)}
              data-testid="vault-status-btn"
              title="Open Vault & Provider Settings"
            >
              {vaultLabel}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setSettingsOpen(true)}
              data-testid="open-settings-btn"
            >
              Settings
            </button>
          </div>
        </div>

        <div className="top-bar-row">
          <fieldset
            className="mode-toggle"
            aria-label="Execution Mode"
            data-testid="mode-toggle"
          >
            <button
              type="button"
              aria-pressed={mode === 'read'}
              className={`mode-btn ${mode === 'read' ? 'mode-btn-active' : ''}`}
              onClick={() => void handleModeChange('read')}
              data-testid="mode-read-btn"
            >
              Read
            </button>
            <button
              type="button"
              aria-pressed={mode === 'act'}
              className={`mode-btn ${mode === 'act' ? 'mode-btn-act-active' : ''}`}
              onClick={() => void handleModeChange('act')}
              data-testid="mode-act-btn"
            >
              Act
            </button>
          </fieldset>

          <div className="tab-pill-group">
            <span
              className="tab-pill"
              title={activeTab?.url || tabHost}
              data-testid="active-tab-pill"
            >
              {tabHost}
            </span>
            {activeTab?.incognito ? (
              <span
                className="badge badge-warn"
                data-testid="incognito-badge"
                title="Private browsing: checkpoints and history are suppressed."
              >
                Private
              </span>
            ) : null}
            {activeTab && isHttpUrl(activeTab.url) ? (
              domainDecision && !domainDecision.allowed ? (
                <span
                  className="badge badge-danger"
                  data-testid="domain-blocked-badge"
                >
                  Blocked
                </span>
              ) : hasSitePermission ? (
                <span
                  className="badge badge-ok"
                  data-testid="site-access-granted"
                >
                  Site OK
                </span>
              ) : (
                <button
                  type="button"
                  className="btn btn-warn btn-xs"
                  onClick={() => void handleRequestSitePermission()}
                  data-testid="grant-site-access-btn"
                >
                  Grant site access
                </button>
              )
            ) : activeTab ? (
              <span
                className="badge badge-danger"
                data-testid="restricted-surface-badge"
              >
                Restricted
              </span>
            ) : null}
          </div>
        </div>
      </header>

      {permissionNotice ? (
        <div
          className="banner banner-warn"
          role="status"
          data-testid="permission-notice"
        >
          <span>{permissionNotice}</span>
          <button
            type="button"
            className="btn-link"
            onClick={() => setPermissionNotice(null)}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {resumableCheckpoint && !isRunning ? (
        <div className="banner banner-info" data-testid="resume-banner">
          <span>
            Interrupted run: <strong>{resumableCheckpoint.goal}</strong>
          </span>
          <div className="btn-row">
            <button
              type="button"
              className="btn btn-primary btn-xs"
              onClick={() => void handleResumeCheckpoint()}
              data-testid="resume-session-btn"
            >
              Resume
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={() => {
                void sessionStore.deleteCheckpoint(
                  resumableCheckpoint.sessionId,
                );
                setResumableCheckpoint(null);
              }}
            >
              Discard
            </button>
          </div>
        </div>
      ) : null}

      <section
        className="transcript-stream"
        aria-label="Agent Transcript"
        data-testid="transcript-stream"
      >
        {transcript.length === 0 ? (
          <div className="empty-state">
            <p className="empty-title">
              Ready on <strong>{activeProfile.name}</strong> ({settings.model})
            </p>
            <p className="empty-sub">
              Currently in <code>{mode}</code> mode. Ask a question to inspect
              this page, or switch to <code>Act</code> to interact with form
              controls.
            </p>
          </div>
        ) : null}

        {transcript.map((item) => {
          if (item.kind === 'user') {
            return (
              <div key={item.id} className="msg msg-user">
                <div className="msg-label">You</div>
                <div className="msg-body">{item.text}</div>
              </div>
            );
          }

          if (item.kind === 'assistant') {
            return (
              <div
                key={item.id}
                className="msg msg-assistant"
                data-testid="assistant-message"
              >
                <div className="msg-label">
                  Agent {item.streaming ? '(streaming...)' : ''}
                </div>
                {item.reasoning ? (
                  <details className="reasoning-block">
                    <summary>Reasoning</summary>
                    <pre className="reasoning-text">{item.reasoning}</pre>
                  </details>
                ) : null}
                <SafeMarkdown text={item.text} />
              </div>
            );
          }

          if (item.kind === 'tool_pending') {
            return (
              <div
                key={item.id}
                className="tool-pending"
                data-testid={`pending-${item.tool}`}
              >
                Running <code>{item.tool}</code>...
              </div>
            );
          }

          if (item.kind === 'receipt') {
            return <ActionReceiptCard key={item.id} receipt={item.receipt} />;
          }

          if (item.kind === 'hitl') {
            return (
              <HitlCard
                key={item.id}
                request={item.request}
                resolution={item.resolution}
                onResolve={handleHitlResolve}
              />
            );
          }

          return (
            <div
              key={item.id}
              className={`notice notice-${item.tone}`}
              role="status"
              data-testid={`notice-${item.tone}`}
            >
              <div>{item.text}</div>
              {item.detail ? (
                <pre className="notice-detail">{item.detail}</pre>
              ) : null}
            </div>
          );
        })}

        <div ref={transcriptEndRef} />
      </section>

      <footer className="composer-footer">
        <form
          className="composer-form"
          onSubmit={(e) => {
            e.preventDefault();
            void handleStartRun();
          }}
        >
          <textarea
            className="input composer-input"
            rows={2}
            placeholder={
              mode === 'read'
                ? 'Ask about this page (Read-only mode)...'
                : 'Describe task to execute on this page (Act mode)...'
            }
            value={goalInput}
            onInput={(e) =>
              setGoalInput((e.target as HTMLTextAreaElement).value)
            }
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleStartRun();
              }
            }}
            disabled={isRunning}
            data-testid="goal-input"
          />
          <div className="composer-controls">
            <span className="provider-chip">
              {activeProfile.name} · {settings.model}
            </span>
            <div className="btn-row">
              {isRunning ? (
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={handleStopRun}
                >
                  Stop
                </button>
              ) : (
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={goalInput.trim().length === 0}
                  data-testid="run-goal-btn"
                >
                  Run
                </button>
              )}
            </div>
          </div>
        </form>
      </footer>

      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={settings}
        onUpdateSettings={async (next) => {
          const saved = await saveUiSettings(next);
          setSettings(saved);
        }}
        vaultStore={vaultStore}
        vaultStatus={vaultStatus}
        onRefreshVaultStatus={refreshVaultStatus}
        hostPermissions={hostPermissions}
        hasAllUrls={hasAllUrls}
        onRefreshPermissions={refreshGlobalPermissions}
        mockScriptText={mockScriptText}
        onSaveMockScript={async (script, rawText) => {
          await saveMockScriptOverride(script);
          setMockScriptOverride(script ?? undefined);
          setMockScriptText(rawText);
        }}
      />
    </main>
  );
}
