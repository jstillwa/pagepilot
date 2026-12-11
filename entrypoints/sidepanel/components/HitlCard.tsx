import { useState } from 'preact/hooks';
import type {
  HitlDecision,
  HitlRequest,
} from '../../../src/agent/orchestrator';

export interface HitlCardProps {
  request: HitlRequest;
  resolution?: HitlDecision;
  onResolve: (requestId: string, decision: HitlDecision) => void;
}

export function HitlCard({ request, resolution, onResolve }: HitlCardProps) {
  const [replyText, setReplyText] = useState('');
  const isResolved = resolution !== undefined;

  const isTakeover = request.kind === 'takeover';
  const isAskUser = request.kind === 'ask_user';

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

  const target = request.target;

  return (
    <section
      className={cardClass}
      aria-label={title}
      data-testid={`hitl-card-${request.kind}`}
    >
      <header className="hitl-header">
        <span className="hitl-title">{title}</span>
        <span className="badge badge-neutral">{request.tool}</span>
        {isResolved ? (
          <span
            className={`badge ${resolution.approved ? 'badge-ok' : 'badge-danger'}`}
            data-testid="hitl-resolution-badge"
          >
            {resolution.approved ? 'Approved' : 'Rejected'}
          </span>
        ) : null}
      </header>

      <p className="hitl-summary">{request.summary}</p>

      {request.prompt ? <p className="hitl-prompt">{request.prompt}</p> : null}

      {request.reasons.length > 0 ? (
        <div className="hitl-reasons">
          {request.reasons.map((reason) => (
            <span key={reason} className="badge badge-warn">
              {reason}
            </span>
          ))}
        </div>
      ) : null}

      {target ? (
        <dl className="hitl-target-meta" data-testid="hitl-target-meta">
          {target.accessibleName ? (
            <>
              <dt>Target</dt>
              <dd>{target.accessibleName}</dd>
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
          {target.targetUrl ? (
            <>
              <dt>Target URL</dt>
              <dd className="mono-wrap">{target.targetUrl}</dd>
            </>
          ) : null}
          {target.formAction ? (
            <>
              <dt>Form Action</dt>
              <dd className="mono-wrap">
                {target.formMethod ? `${target.formMethod} ` : ''}
                {target.formAction}
              </dd>
            </>
          ) : null}
        </dl>
      ) : null}

      {isTakeover && !isResolved ? (
        <p className="hitl-takeover-note">
          Complete this sensitive step directly in the browser tab, then click{' '}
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
                placeholder="Type your response..."
                value={replyText}
                onInput={(e) =>
                  setReplyText((e.target as HTMLInputElement).value)
                }
                data-testid="hitl-ask-input"
              />
              <div className="hitl-btn-row">
                <button
                  type="submit"
                  className="btn btn-primary"
                  data-testid="hitl-approve-btn"
                >
                  Send Reply
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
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
              </div>
            </form>
          ) : (
            <div className="hitl-btn-row">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => onResolve(request.id, { approved: true })}
                data-testid="hitl-approve-btn"
              >
                {isTakeover ? 'I Completed This Step' : 'Approve'}
              </button>
              <button
                type="button"
                className="btn btn-danger"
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
            </div>
          )}
        </div>
      ) : resolution.userResponse ? (
        <p className="hitl-resolved-reply">
          Reply: <span>{resolution.userResponse}</span>
        </p>
      ) : null}
    </section>
  );
}
