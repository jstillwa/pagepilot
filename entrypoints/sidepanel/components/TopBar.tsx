import type { SessionCheckpoint } from '../../../src/agent/session-store';
import type { AgentMode } from '../../../src/driver/types';
import type { DomainPolicyDecision } from '../../../src/safety/domain-policy';
import { redactUrl } from '../../../src/safety/redactor';
import type { VaultStatus } from '../../../src/vault/vault-store';
import {
  type ActiveTabSummary,
  formatTabHost,
  isHttpUrl,
} from '../hooks/useActiveTab';

export interface TopBarTabProps {
  activeTab: ActiveTabSummary | null;
  domainDecision: DomainPolicyDecision | null;
  hasSitePermission: boolean;
  permissionNotice: string | null;
  requestSitePermission: () => Promise<void>;
  dismissPermissionNotice: () => void;
}

export interface TopBarRunnerProps {
  isRunning: boolean;
  mode: AgentMode;
  resumableCheckpoint: SessionCheckpoint | null;
  handleStopRun: () => void;
  handleModeChange: (nextMode: AgentMode) => Promise<void>;
  handleResumeCheckpoint: () => void;
  handleDiscardCheckpoint: () => void;
}

export interface TopBarProps {
  vaultStatus: VaultStatus | null;
  tab: TopBarTabProps;
  runner: TopBarRunnerProps;
  onOpenSettings: (
    target: 'settings' | 'vault',
    triggerEl: HTMLElement | null,
  ) => void;
}

function getVaultLabel(vaultStatus: VaultStatus | null): string {
  if (!vaultStatus) return 'Vault';
  if (vaultStatus.mode === 'convenience') return 'Unencrypted';
  if (vaultStatus.mode === 'session') return 'Session RAM';
  if (!vaultStatus.initialized) return 'Setup Vault';
  return vaultStatus.locked ? 'Locked' : 'Unlocked';
}

function renderTabAccessBadge(
  activeTab: ActiveTabSummary | null,
  domainDecision: DomainPolicyDecision | null,
  hasSitePermission: boolean,
  onRequestSitePermission: () => void,
) {
  if (!activeTab) return null;
  if (!isHttpUrl(activeTab.url)) {
    return (
      <span
        className="badge badge-danger"
        data-testid="restricted-surface-badge"
      >
        Restricted
      </span>
    );
  }
  if (domainDecision && !domainDecision.allowed) {
    return (
      <span className="badge badge-danger" data-testid="domain-blocked-badge">
        Blocked
      </span>
    );
  }
  if (hasSitePermission) {
    return (
      <span className="badge badge-ok" data-testid="site-access-granted">
        Site OK
      </span>
    );
  }
  return (
    <button
      type="button"
      className="btn btn-warn btn-xs"
      onClick={onRequestSitePermission}
      data-testid="grant-site-access-btn"
    >
      Grant site access
    </button>
  );
}

export function TopBar({
  vaultStatus,
  tab,
  runner,
  onOpenSettings,
}: TopBarProps) {
  const { activeTab, domainDecision, hasSitePermission, permissionNotice } =
    tab;
  const { isRunning, mode, resumableCheckpoint } = runner;
  const vaultLabel = getVaultLabel(vaultStatus);
  const tabHost = activeTab
    ? formatTabHost(activeTab.url, activeTab.title)
    : 'No active tab';
  const safeTabTitleAttr = activeTab?.url ? redactUrl(activeTab.url) : tabHost;

  return (
    <>
      <header className="top-bar">
        <div className="top-bar-row">
          <h1 className="brand-title">BYOK Browser Agent (Alpha)</h1>
          <div className="top-bar-actions">
            {isRunning ? (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={runner.handleStopRun}
                data-testid="stop-run-btn"
              >
                Stop
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              aria-label={`Key Vault: ${vaultLabel} — Open vault settings`}
              onClick={(e) => onOpenSettings('vault', e.currentTarget)}
              data-testid="vault-status-btn"
              title="Open Vault & Provider Settings"
            >
              {vaultLabel}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={(e) => onOpenSettings('settings', e.currentTarget)}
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
              onClick={() => void runner.handleModeChange('read')}
              data-testid="mode-read-btn"
            >
              Read
            </button>
            <button
              type="button"
              aria-pressed={mode === 'act'}
              className={`mode-btn ${mode === 'act' ? 'mode-btn-act-active' : ''}`}
              onClick={() => void runner.handleModeChange('act')}
              data-testid="mode-act-btn"
            >
              Act
            </button>
          </fieldset>

          <div className="tab-pill-group">
            <span
              className="tab-pill"
              title={safeTabTitleAttr}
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
            {renderTabAccessBadge(
              activeTab,
              domainDecision,
              hasSitePermission,
              () => void tab.requestSitePermission(),
            )}
          </div>
        </div>
      </header>

      {permissionNotice ? (
        <div
          className="banner banner-warn"
          role="alert"
          data-testid="permission-notice"
        >
          <span>{permissionNotice}</span>
          <button
            type="button"
            className="btn-link"
            onClick={tab.dismissPermissionNotice}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {resumableCheckpoint && !isRunning ? (
        <div className="banner banner-info" data-testid="resume-banner">
          <span>
            Interrupted ({resumableCheckpoint.mode} mode):{' '}
            <strong>{resumableCheckpoint.goal}</strong>
          </span>
          <div className="btn-row">
            <button
              type="button"
              className="btn btn-primary btn-xs"
              onClick={runner.handleResumeCheckpoint}
              data-testid="resume-session-btn"
            >
              Resume
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={runner.handleDiscardCheckpoint}
            >
              Discard
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}
