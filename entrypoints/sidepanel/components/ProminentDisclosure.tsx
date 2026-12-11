import { PBKDF2_ITERATIONS } from '../../../src/vault/crypto';

export interface ProminentDisclosureProps {
  onAccept: () => void;
  busy?: boolean;
}

export function ProminentDisclosure({
  onAccept,
  busy = false,
}: ProminentDisclosureProps) {
  return (
    <section
      className="disclosure-shell"
      aria-labelledby="disclosure-title"
      data-testid="prominent-disclosure"
    >
      <header className="disclosure-header">
        <span className="badge badge-info">First-Run Data Notice</span>
        <h1>BYOK Browser Agent (Alpha)</h1>
      </header>

      <div className="disclosure-body">
        <h2 id="disclosure-title">How Your Data &amp; API Keys Are Handled</h2>
        <ul className="disclosure-list">
          <li>
            <strong>Direct BYOK Streaming:</strong> Page DOM snapshots, active
            tab URLs, titles, and masked screenshots from tabs you run the agent
            on are sent directly from this Side Panel to the LLM provider you
            configure (cloud or local). No intermediary developer proxy or
            telemetry server receives your data.
          </li>
          <li>
            <strong>Encrypted Key Vault (Default):</strong> API keys are
            encrypted at rest in extension local storage using WebCrypto
            AES-256-GCM (PBKDF2-SHA256,{' '}
            {PBKDF2_ITERATIONS.toLocaleString('en-US')} iterations) and kept in
            RAM-only session storage while unlocked.
          </li>
          <li>
            <strong>Read-Only Default &amp; Action Gates:</strong> Sessions
            default to <code>Read</code> mode. Switching to <code>Act</code>{' '}
            enables page interaction while still requiring your confirmation for
            destructive, submit, upload, or cross-origin actions and human
            takeover for payments, logins, and CAPTCHAs.
          </li>
          <li>
            <strong>Private Browsing &amp; Domain Guards:</strong> Banking,
            password manager, and identity-provider domains are blocked by
            default, and Private/Incognito tabs never write persistent history
            or checkpoints.
          </li>
        </ul>
      </div>

      <footer className="disclosure-footer">
        <button
          type="button"
          className="btn btn-primary btn-block"
          disabled={busy}
          onClick={onAccept}
          data-testid="accept-disclosure-btn"
        >
          {busy ? 'Saving...' : 'I Understand & Continue'}
        </button>
      </footer>
    </section>
  );
}
