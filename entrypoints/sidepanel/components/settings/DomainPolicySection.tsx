import { useEffect, useState } from 'preact/hooks';
import type { HostPermissionManager } from '../../../../src/permissions/host-permissions';
import { getErrorMessage } from '../../../../src/shared/errors';
import {
  formatDomainListText,
  parseDomainListText,
  type SaveUiSettingsOptions,
  type SidePanelUiSettings,
} from '../../storage';

export interface DomainPolicySectionProps {
  settings: SidePanelUiSettings;
  onUpdateSettings: (
    next: SidePanelUiSettings,
    options?: SaveUiSettingsOptions,
  ) => Promise<void>;
  hostPermissions: HostPermissionManager;
  hasAllUrls: boolean;
  onRefreshPermissions: () => Promise<void>;
  onFeedback: (kind: 'ok' | 'err', text: string) => void;
}

export function DomainPolicySection({
  settings,
  onUpdateSettings,
  hostPermissions,
  hasAllUrls,
  onRefreshPermissions,
  onFeedback,
}: DomainPolicySectionProps) {
  const [allowlistText, setAllowlistText] = useState(
    formatDomainListText(settings.domainPolicy.allowlist),
  );
  const [blocklistText, setBlocklistText] = useState(
    formatDomainListText(settings.domainPolicy.blocklist),
  );
  const [guardlistOverridesText, setGuardlistOverridesText] = useState(
    formatDomainListText(settings.domainPolicy.guardlistOverrides),
  );
  const [includeGuardlist, setIncludeGuardlist] = useState(
    settings.domainPolicy.includeDefaultGuardlist !== false,
  );

  useEffect(() => {
    setAllowlistText(formatDomainListText(settings.domainPolicy.allowlist));
    setBlocklistText(formatDomainListText(settings.domainPolicy.blocklist));
    setGuardlistOverridesText(
      formatDomainListText(settings.domainPolicy.guardlistOverrides),
    );
    setIncludeGuardlist(
      settings.domainPolicy.includeDefaultGuardlist !== false,
    );
  }, [settings.domainPolicy]);

  const handleSaveDomainPolicy = async () => {
    try {
      await onUpdateSettings({
        ...settings,
        domainPolicy: {
          allowlist: parseDomainListText(allowlistText),
          blocklist: parseDomainListText(blocklistText),
          includeDefaultGuardlist: includeGuardlist,
          guardlistOverrides: parseDomainListText(guardlistOverridesText),
        },
      });
      onFeedback('ok', 'Domain policy updated.');
    } catch (err) {
      onFeedback(
        'err',
        getErrorMessage(err, 240, 'Could not save domain policy.'),
      );
    }
  };

  const handleToggleAllUrls = async () => {
    try {
      if (hasAllUrls) {
        await hostPermissions.revokeAllUrlsPermission();
        await onRefreshPermissions();
        onFeedback('ok', 'Revoked <all_urls> autonomous browsing permission.');
      } else {
        const res = await hostPermissions.requestAllUrlsPermission();
        await onRefreshPermissions();
        if (res.granted) {
          onFeedback(
            'ok',
            'Granted <all_urls> autonomous browsing permission.',
          );
        } else {
          onFeedback(
            'err',
            res.error ?? '<all_urls> permission request declined.',
          );
        }
      }
    } catch (err) {
      onFeedback('err', getErrorMessage(err, 240, 'Permission update failed.'));
    }
  };

  return (
    <section className="drawer-card">
      <h3>Domain Policy &amp; Autonomous Access</h3>

      <label className="checkbox-row">
        <input
          type="checkbox"
          checked={includeGuardlist}
          onChange={(e) => setIncludeGuardlist(e.currentTarget.checked)}
          data-testid="guardlist-checkbox"
        />
        <span>
          Enable default guardlist (blocks banking, password managers, IdPs)
        </span>
      </label>

      <label className="field">
        <span>Allowed Domains (empty = allow any non-blocked site)</span>
        <textarea
          className="input textarea"
          rows={2}
          value={allowlistText}
          onInput={(e) => setAllowlistText(e.currentTarget.value)}
          placeholder="example.com&#10;localhost"
          data-testid="allowlist-input"
        />
      </label>

      <label className="field">
        <span>Blocked Domains</span>
        <textarea
          className="input textarea"
          rows={2}
          value={blocklistText}
          onInput={(e) => setBlocklistText(e.currentTarget.value)}
          placeholder="internal.corp.example"
          data-testid="blocklist-input"
        />
      </label>

      <label className="field">
        <span>Guardlist Overrides (explicit opt-in)</span>
        <textarea
          className="input textarea"
          rows={2}
          value={guardlistOverridesText}
          onInput={(e) => setGuardlistOverridesText(e.currentTarget.value)}
          placeholder="accounts.google.com"
        />
      </label>

      <div className="btn-row">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => void handleSaveDomainPolicy()}
          data-testid="save-domain-policy-btn"
        >
          Save Domain Policy
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void handleToggleAllUrls()}
          data-testid="toggle-all-urls-btn"
        >
          {hasAllUrls
            ? 'Revoke <all_urls> Access'
            : 'Enable <all_urls> Autonomous Mode'}
        </button>
      </div>
    </section>
  );
}
