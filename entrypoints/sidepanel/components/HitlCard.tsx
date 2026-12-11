import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type {
  HitlDecision,
  HitlKind,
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

interface HitlKindMeta {
  readonly cardClass: string;
  readonly title: string;
  readonly approvedLabel: string;
  readonly rejectedLabel: string;
  readonly rejectButtonLabel: string;
  readonly rejectReason: string;
  readonly approveButtonLabel?: string;
}

const HITL_KIND_META: Readonly<Record<HitlKind, HitlKindMeta>> = {
  confirm: {
    cardClass: 'hitl-card hitl-confirm',
    title: 'Action Confirmation Required',
    approvedLabel: 'Approved',
    rejectedLabel: 'Rejected',
    rejectButtonLabel: 'Reject',
    rejectReason: 'User rejected action.',
  },
  takeover: {
    cardClass: 'hitl-card hitl-takeover',
    title: 'Human Takeover Required',
    approvedLabel: 'Completed',
    rejectedLabel: 'Cancelled',
    rejectButtonLabel: 'Cancel',
    rejectReason: 'User cancelled takeover.',
    approveButtonLabel: 'I Completed This Step',
  },
  ask_user: {
    cardClass: 'hitl-card hitl-ask',
    title: 'Agent Question',
    approvedLabel: 'Replied',
    rejectedLabel: 'Dismissed',
    rejectButtonLabel: 'Dismiss',
    rejectReason: 'User dismissed prompt.',
    approveButtonLabel: 'Send Reply',
  },
};

function renderResolutionNote(
  kind: HitlKind,
  resolution: HitlDecision,
): ComponentChildren {
  if (
    resolution.userResponse !== undefined ||
    (kind === 'ask_user' && resolution.approved)
  ) {
    return <p className="hitl-resolved-reply">Reply submitted</p>;
  }
  if (resolution.reason) {
    return (
      <p className="hitl-resolved-reply">{redactText(resolution.reason)}</p>
    );
  }
  return null;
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

  const meta = HITL_KIND_META[request.kind];
  const isTakeover = request.kind === 'takeover';
  const isAskUser = request.kind === 'ask_user';
  const isDestructive = request.reasons.includes('DESTRUCTIVE_ACTION');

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

  const approveButtonLabel =
    meta.approveButtonLabel ??
    (isDestructive ? 'Confirm Destructive Action' : 'Approve Action');
  const approveButtonClass = isDestructive
    ? 'btn btn-danger'
    : 'btn btn-caution';

  const dialogA11yProps = isResolved
    ? {}
    : {
        role: 'alertdialog' as const,
        'aria-modal': 'false' as const,
        'aria-live': 'assertive' as const,
      };

  return (
    <section
      {...dialogA11yProps}
      aria-labelledby={titleId}
      aria-describedby={summaryId}
      className={meta.cardClass}
      data-testid={`hitl-card-${request.kind}`}
    >
      <header className="hitl-header">
        <h3 ref={titleRef} id={titleId} className="hitl-title" tabIndex={-1}>
          {meta.title}
        </h3>
        <span className="badge badge-neutral">{request.tool}</span>
        {isResolved ? (
          <span
            className={`badge ${resolution.approved ? 'badge-ok' : 'badge-danger'}`}
            data-testid="hitl-resolution-badge"
          >
            {resolution.approved ? meta.approvedLabel : meta.rejectedLabel}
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
                onInput={(e) => setReplyText(e.currentTarget.value)}
                data-testid="hitl-ask-input"
              />
              <div className="hitl-btn-row">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() =>
                    onResolve(request.id, {
                      approved: false,
                      reason: meta.rejectReason,
                    })
                  }
                  data-testid="hitl-reject-btn"
                >
                  {meta.rejectButtonLabel}
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  data-testid="hitl-approve-btn"
                >
                  {approveButtonLabel}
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
                    reason: meta.rejectReason,
                  })
                }
                data-testid="hitl-reject-btn"
              >
                {meta.rejectButtonLabel}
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
      ) : (
        renderResolutionNote(request.kind, resolution)
      )}
    </section>
  );
}
