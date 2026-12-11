import { useEffect, useRef, useState } from 'preact/hooks';
import type {
  HitlDecision,
  HitlRequest,
} from '../../../src/agent/orchestrator';
import type { ActionRiskReason } from '../../../src/safety/action-classifier';
import { redactText, redactUrl } from '../../../src/safety/redactor';

export interface HitlCardProps {
  request: HitlRequest;
  resolution?: HitlDecision;
  onResolve: (requestId: string, decision: HitlDecision) => void;
}

const RISK_REASON_LABELS: Readonly<Record<ActionRiskReason, string>> = {
  READ_ONLY: 'Read-only',
  BENIGN_INTERACTION: 'Standard interaction',
  PAYMENT_OR_CHECKOUT: 'Payment / checkout',
  AUTH_OR_CREDENTIAL: 'Login / credential',
  CAPTCHA_CHALLENGE: 'CAPTCHA verification',
  FILE_SYSTEM_PICKER: 'File system picker',
  DESTRUCTIVE_ACTION: 'Destructive action',
  PUBLISH_OR_SUBMIT: 'Publish / form submit',
  OAUTH_OR_CONSENT: 'OAuth / consent',
  FILE_UPLOAD: 'File upload',
  CROSS_ORIGIN_NAVIGATION: 'Cross-origin navigation',
};

function getResolutionLabel(
  kind: HitlRequest['kind'],
  approved: boolean,
): string {
  if (kind === 'takeover') return approved ? 'Completed' : 'Cancelled';
  if (kind === 'ask_user') return approved ? 'Replied' : 'Dismissed';
  return approved ? 'Approved' : 'Rejected';
}

export function HitlCard({ request, resolution, onResolve }: HitlCardProps) {
  const [replyText, setReplyText] = useState('');
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const isResolved = resolution !== undefined;

  useEffect(() => {
    if (!isResolved) {
      titleRef.current?.focus();
    }
  }, [isResolved]);

  const isTakeover = request.kind === 'takeover';
  const isAskUser = request.kind === 'ask_user';
  const isDestructive = request.reasons.includes('DESTRUCTIVE_ACTION');

  const cardClass = isTakeover
    ? 'hitl-card hitl-takeover'
    : isAskUser
      ? 'hitl-card hitl-ask'
      : 'hitl-card hitl-confirm';

  const title = isTakeover
    ? 'Human Takeover Required'
    : isAskUser
      ? 'Agent Question'
      : 'Action Confirmation Required';

  const titleId = `hitl-title-${request.id}`;
  const summaryId = `hitl-summary-${request.id}`;

  const target = request.target;
  const safeTargetName = target?.accessibleName
    ? redactText(target.accessibleName)
    : '';
  const safeTargetUrl = target?.targetUrl ? redactUrl(target.targetUrl) : '';
  const safeFormAction = target?.formAction ? redactUrl(target.formAction) : '';
  const safeSummary = redactText(request.summary);
  const safePrompt = request.prompt ? redactText(request.prompt) : '';

  const approveButtonLabel = isTakeover
    ? 'I Completed This Step'
    : isDestructive
      ? 'Confirm Destructive Action'
      : 'Approve Action';
  const approveButtonClass = isDestructive
    ? 'btn btn-danger'
    : 'btn btn-caution';

  return (
    <section
      role="alertdialog"
      aria-modal="false"
      aria-labelledby={titleId}
      aria-describedby={summaryId}
      aria-live="assertive"
      className={cardClass}
      data-testid={`hitl-card-${request.kind}`}
    >
      <header className="hitl-header">
        <h3 ref={titleRef} id={titleId} className="hitl-title" tabIndex={-1}>
          {title}
        </h3>
        <span className="badge badge-neutral">{request.tool}</span>
        {isResolved ? (
          <span
            className={`badge ${resolution.approved ? 'badge-ok' : 'badge-danger'}`}
            data-testid="hitl-resolution-badge"
          >
            {getResolutionLabel(request.kind, resolution.approved)}
          </span>
        ) : null}
      </header>

      <p id={summaryId} className="hitl-summary">
        {safeSummary}
      </p>

      {safePrompt ? <p className="hitl-prompt">{safePrompt}</p> : null}

      {request.reasons.length > 0 ? (
        <div className="hitl-reasons">
          {request.reasons.map((reason) => (
            <span key={reason} className="badge badge-warn" title={reason}>
              {RISK_REASON_LABELS[reason] ?? reason}
            </span>
          ))}
        </div>
      ) : null}

      {target ? (
        <dl className="hitl-target-meta" data-testid="hitl-target-meta">
          {safeTargetName ? (
            <>
              <dt>Target</dt>
              <dd>{safeTargetName}</dd>
            </>
          ) : null}
          {target.ref ? (
            <>
              <dt>Ref</dt>
              <dd>
                <code>{target.ref}</code>
              </dd>
            </>
          ) : null}
          {target.tagName || target.role ? (
            <>
              <dt>Element</dt>
              <dd>
                <code>
                  {[target.tagName, target.role].filter(Boolean).join(' / ')}
                </code>
              </dd>
            </>
          ) : null}
          {safeTargetUrl ? (
            <>
              <dt>Target URL</dt>
              <dd className="mono-wrap">{safeTargetUrl}</dd>
            </>
          ) : null}
          {safeFormAction ? (
            <>
              <dt>Form Action</dt>
              <dd className="mono-wrap">
                {target.formMethod ? `${target.formMethod} ` : ''}
                {safeFormAction}
              </dd>
            </>
          ) : null}
        </dl>
      ) : null}

      {isTakeover && !isResolved ? (
        <p className="hitl-takeover-note">
          Complete this sensitive step directly in the browser tab, then select{' '}
          <strong>I Completed This Step</strong> so the agent can re-read the
          page.
        </p>
      ) : null}

      {!isResolved ? (
        <div className="hitl-actions">
          {isAskUser ? (
            <form
              className="hitl-ask-form"
              onSubmit={(e) => {
                e.preventDefault();
                onResolve(request.id, {
                  approved: true,
                  userResponse: replyText.trim() || 'Continue',
                });
              }}
            >
              <input
                type="text"
                className="input"
                aria-label={
                  safePrompt
                    ? `Reply to agent: ${safePrompt}`
                    : 'Reply to agent question'
                }
                placeholder="Type your response..."
                value={replyText}
                onInput={(e) =>
                  setReplyText((e.target as HTMLInputElement).value)
                }
                data-testid="hitl-ask-input"
              />
              <div className="hitl-btn-row">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() =>
                    onResolve(request.id, {
                      approved: false,
                      reason: 'User dismissed prompt.',
                    })
                  }
                  data-testid="hitl-reject-btn"
                >
                  Dismiss
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  data-testid="hitl-approve-btn"
                >
                  Send Reply
                </button>
              </div>
            </form>
          ) : (
            <div className="hitl-btn-row">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() =>
                  onResolve(request.id, {
                    approved: false,
                    reason: isTakeover
                      ? 'User cancelled takeover.'
                      : 'User rejected action.',
                  })
                }
                data-testid="hitl-reject-btn"
              >
                {isTakeover ? 'Cancel' : 'Reject'}
              </button>
              <button
                type="button"
                className={approveButtonClass}
                onClick={() => onResolve(request.id, { approved: true })}
                data-testid="hitl-approve-btn"
              >
                {approveButtonLabel}
              </button>
            </div>
          )}
        </div>
      ) : resolution.userResponse ? (
        <p className="hitl-resolved-reply">
          Reply: <span>{redactText(resolution.userResponse)}</span>
        </p>
      ) : resolution.reason ? (
        <p className="hitl-resolved-reply">{redactText(resolution.reason)}</p>
      ) : null}
    </section>
  );
}
