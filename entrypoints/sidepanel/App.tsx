import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'preact/hooks';
import { AgentOrchestrator } from '../../src/agent/orchestrator';
import { AgentSessionStore } from '../../src/agent/session-store';
import { HostPermissionManager } from '../../src/permissions/host-permissions';
import { VaultStore } from '../../src/vault/vault-store';
import { ComposerFooter } from './components/ComposerFooter';
import { ProminentDisclosure } from './components/ProminentDisclosure';
import { SettingsDrawer } from './components/SettingsDrawer';
import { TopBar } from './components/TopBar';
import { TranscriptStream } from './components/TranscriptStream';
import { useActiveTab } from './hooks/useActiveTab';
import { useAgentRunner } from './hooks/useAgentRunner';
import * as storage from './storage';

export type { ActiveTabSummary } from './hooks/useActiveTab';

export interface AppProps {
  orchestrator?: AgentOrchestrator;
  vaultStore?: VaultStore;
  sessionStore?: AgentSessionStore;
  hostPermissions?: HostPermissionManager;
  initialDisclosureAccepted?: boolean;
}

export function App(props: AppProps) {
  const vaultStore = useMemo(
    () => props.vaultStore ?? new VaultStore(),
    [props.vaultStore],
  );
  const sessionStore = useMemo(
    () => props.sessionStore ?? new AgentSessionStore(),
    [props.sessionStore],
  );
  const hostPermissions = useMemo(
    () => props.hostPermissions ?? new HostPermissionManager(),
    [props.hostPermissions],
  );
  const orchestrator = useMemo(
    () =>
      props.orchestrator ?? new AgentOrchestrator({ vaultStore, sessionStore }),
    [props.orchestrator, vaultStore, sessionStore],
  );

  const [disclosure, setDisclosure] = useState({
    accepted: props.initialDisclosureAccepted ?? false,
    busy: false,
  });
  const userAcceptedRef = useRef(false);
  const [settingsDialog, setSettingsDialog] = useState<{
    open: boolean;
    target: 'settings' | 'vault';
  }>({ open: false, target: 'settings' });
  const [panelState, setPanelState] = useState(storage.createDefaultPanelState);

  const panelShellRef = useRef<HTMLDivElement | null>(null);
  const settingsTriggerRef = useRef<HTMLElement | null>(null);
  const tabState = useActiveTab(
    hostPermissions,
    panelState.settings.domainPolicy,
  );
  const runner = useAgentRunner({
    orchestrator,
    sessionStore,
    settings: panelState.settings,
    mockScriptOverride: panelState.mockOverride,
    activeTab: tabState.activeTab,
    domainDecision: tabState.domainDecision,
  });

  const refreshVaultStatus = useCallback(async () => {
    const vaultStatus = await vaultStore.getStatus().catch(() => null);
    setPanelState((s) => ({ ...s, vaultStatus }));
  }, [vaultStore]);

  useEffect(() => {
    let cancelled = false;
    void storage
      .loadInitialSidePanelState(vaultStore, props.initialDisclosureAccepted)
      .then(({ disclosureAccepted, ...rest }) => {
        if (cancelled) return;
        if (!userAcceptedRef.current)
          setDisclosure((d) => ({ ...d, accepted: disclosureAccepted }));
        setPanelState(rest);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [props.initialDisclosureAccepted, vaultStore]);

  useEffect(
    () => vaultStore.onStatusChanged(() => void refreshVaultStatus()),
    [vaultStore, refreshVaultStatus],
  );

  // Keep underlying panel shell inert while Settings dialog is open; restore focus strictly after inert removal.
  useEffect(() => {
    const shell = panelShellRef.current;
    if (!shell) return;
    shell.inert = settingsDialog.open;
    if (settingsDialog.open) {
      shell.setAttribute('inert', '');
      void refreshVaultStatus();
    } else {
      shell.removeAttribute('inert');
      settingsTriggerRef.current?.focus();
      settingsTriggerRef.current = null;
    }
  }, [settingsDialog.open, refreshVaultStatus]);

  const handleAcceptDisclosure = async () => {
    userAcceptedRef.current = true;
    setDisclosure({ accepted: false, busy: true });
    const accepted = await storage.saveDisclosureAccepted(true).then(
      () => true,
      () => false,
    );
    if (!accepted) userAcceptedRef.current = false;
    setDisclosure({ accepted, busy: false });
  };

  const handleOpenSettings = (
    target: 'settings' | 'vault',
    el: HTMLElement | null,
  ) => {
    settingsTriggerRef.current =
      el ??
      (document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null);
    setSettingsDialog({ open: true, target });
  };
  const handleCloseSettings = useCallback(
    () => setSettingsDialog((prev) => ({ ...prev, open: false })),
    [],
  );

  if (!disclosure.accepted) {
    return (
      <main className="panel-root">
        <ProminentDisclosure
          onAccept={() => void handleAcceptDisclosure()}
          busy={disclosure.busy}
        />
      </main>
    );
  }

  return (
    <main className="panel-root">
      <div
        ref={panelShellRef}
        className="panel-shell"
        data-testid="panel-shell"
      >
        <TopBar
          vaultStatus={panelState.vaultStatus}
          tab={tabState}
          runner={runner}
          onOpenSettings={handleOpenSettings}
        />
        <TranscriptStream settings={panelState.settings} runner={runner} />
        <ComposerFooter settings={panelState.settings} runner={runner} />
      </div>
      <SettingsDrawer
        open={settingsDialog.open}
        initialFocusTarget={settingsDialog.target}
        onClose={handleCloseSettings}
        settings={panelState.settings}
        onUpdateSettings={async (next, opts) => {
          const saved = await storage.saveUiSettings(next, opts);
          setPanelState((s) => ({ ...s, settings: saved }));
        }}
        vaultStore={vaultStore}
        vaultStatus={panelState.vaultStatus}
        onRefreshVaultStatus={refreshVaultStatus}
        hostPermissions={hostPermissions}
        hasAllUrls={tabState.hasAllUrls}
        onRefreshPermissions={tabState.refreshGlobalPermissions}
        mockScriptText={panelState.mockText}
        onSaveMockScript={async (script, rawText) => {
          await storage.saveMockScriptOverride(script);
          setPanelState((s) => ({
            ...s,
            mockOverride: script ?? undefined,
            mockText: rawText,
          }));
        }}
      />
    </main>
  );
}
