import { useCallback, useRef, useState } from 'preact/hooks';
import type { HostPermissionManager } from '../../../src/permissions/host-permissions';
import type { VaultStatus, VaultStore } from '../../../src/vault/vault-store';
import type { SaveUiSettingsOptions, SidePanelUiSettings } from '../storage';
import { DomainPolicySection } from './settings/DomainPolicySection';
import { ProviderConfigSection } from './settings/ProviderConfigSection';
import { useDialogFocusTrap } from './settings/useDialogFocusTrap';
import { VaultSection } from './settings/VaultSection';

export interface SettingsDrawerProps {
  open: boolean;
  initialFocusTarget?: 'settings' | 'vault';
  onClose: () => void;
  settings: SidePanelUiSettings;
  onUpdateSettings: (
    next: SidePanelUiSettings,
    options?: SaveUiSettingsOptions,
  ) => Promise<void>;
  vaultStore: VaultStore;
  vaultStatus: VaultStatus | null;
  onRefreshVaultStatus: () => Promise<void>;
  hostPermissions: HostPermissionManager;
  hasAllUrls: boolean;
  onRefreshPermissions: () => Promise<void>;
}

function SettingsDrawerDialog({
  initialFocusTarget = 'settings',
  onClose,
  settings,
  onUpdateSettings,
  vaultStore,
  vaultStatus,
  onRefreshVaultStatus,
  hostPermissions,
  hasAllUrls,
  onRefreshPermissions,
}: Omit<SettingsDrawerProps, 'open'>) {
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const vaultHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'ok' | 'err';
    text: string;
  } | null>(null);

  useDialogFocusTrap({
    drawerRef,
    initialFocusRef:
      initialFocusTarget === 'vault' ? vaultHeadingRef : closeBtnRef,
    onClose,
  });

  const handleFeedback = useCallback((kind: 'ok' | 'err', text: string) => {
    setFeedback({ kind, text });
  }, []);

  return (
    <div
      ref={drawerRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-drawer-title"
      className="settings-drawer"
      data-testid="settings-drawer"
    >
      <header className="drawer-header">
        <h2 id="settings-drawer-title">Settings &amp; Key Vault</h2>
        <button
          ref={closeBtnRef}
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={onClose}
          data-testid="close-settings-btn"
        >
          Done
        </button>
      </header>

      {feedback ? (
        <div
          className={`feedback-banner ${feedback.kind === 'ok' ? 'feedback-ok' : 'feedback-err'}`}
          role={feedback.kind === 'err' ? 'alert' : 'status'}
          data-testid="settings-feedback"
        >
          {feedback.text}
        </div>
      ) : null}

      <div className="drawer-sections">
        <ProviderConfigSection
          settings={settings}
          onUpdateSettings={onUpdateSettings}
          vaultStore={vaultStore}
          vaultStatus={vaultStatus}
          onRefreshVaultStatus={onRefreshVaultStatus}
          hostPermissions={hostPermissions}
          onRefreshPermissions={onRefreshPermissions}
          onFeedback={handleFeedback}
        />

        <VaultSection
          vaultHeadingRef={vaultHeadingRef}
          vaultStore={vaultStore}
          vaultStatus={vaultStatus}
          onRefreshVaultStatus={onRefreshVaultStatus}
          onFeedback={handleFeedback}
        />

        <DomainPolicySection
          settings={settings}
          onUpdateSettings={onUpdateSettings}
          hostPermissions={hostPermissions}
          hasAllUrls={hasAllUrls}
          onRefreshPermissions={onRefreshPermissions}
          onFeedback={handleFeedback}
        />
      </div>
    </div>
  );
}

export function SettingsDrawer(props: SettingsDrawerProps) {
  if (!props.open) {
    return null;
  }
  return <SettingsDrawerDialog {...props} />;
}
