import { useMemo, useState } from 'preact/hooks';
import type { CheckpointToolReceipt } from '../../../src/agent/session-store';
import { redactReceipt, redactText } from '../../../src/safety/redactor';

export interface ActionReceiptCardProps {
  receipt: CheckpointToolReceipt;
}

function sanitizeReceiptData(
  tool: CheckpointToolReceipt['tool'],
  data: unknown,
): unknown {
  const redacted = redactReceipt(data);
  if (tool !== 'ask_user' || redacted === undefined) {
    return redacted;
  }
  if (typeof redacted === 'string') {
    return '[User reply hidden]';
  }
  if (
    redacted !== null &&
    typeof redacted === 'object' &&
    !Array.isArray(redacted)
  ) {
    const masked: Record<string, unknown> = {
      ...(redacted as Record<string, unknown>),
    };
    if ('response' in masked) {
      masked.response = '[User reply hidden]';
    }
    if ('userResponse' in masked) {
      masked.userResponse = '[User reply hidden]';
    }
    return masked;
  }
  return redacted;
}

export function ActionReceiptCard({ receipt }: ActionReceiptCardProps) {
  const [expanded, setExpanded] = useState(false);

  const safeSummary = useMemo(
    () => redactText(receipt.summary),
    [receipt.summary],
  );
  const safeErrorCode = useMemo(
    () => (receipt.errorCode ? redactText(receipt.errorCode) : undefined),
    [receipt.errorCode],
  );
  const formattedSafeData = useMemo(
    () =>
      receipt.data !== undefined
        ? JSON.stringify(
            sanitizeReceiptData(receipt.tool, receipt.data),
            null,
            2,
          )
        : null,
    [receipt.tool, receipt.data],
  );

  return (
    <div
      className={`receipt-card ${receipt.ok ? 'receipt-ok' : 'receipt-err'}`}
      data-testid={`receipt-${receipt.tool}`}
    >
      <button
        type="button"
        className="receipt-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span
          className={`status-dot ${receipt.ok ? 'dot-ok' : 'dot-err'}`}
          aria-hidden="true"
        />
        <span className="receipt-tool">{receipt.tool}</span>
        {receipt.tabId !== undefined ? (
          <span className="receipt-tab">tab {receipt.tabId}</span>
        ) : null}
        <span className="receipt-summary">{safeSummary}</span>
        <span className="receipt-chevron" aria-hidden="true">
          {expanded ? '▾' : '▸'}
        </span>
      </button>

      {expanded ? (
        <div className="receipt-details" data-testid="receipt-details">
          <div className="receipt-meta">
            <span>Turn {receipt.turn}</span>
            {safeErrorCode ? (
              <span className="badge badge-danger">{safeErrorCode}</span>
            ) : null}
            <span>{new Date(receipt.timestamp).toLocaleTimeString()}</span>
          </div>
          {formattedSafeData !== null ? (
            <pre className="receipt-json">
              <code>{formattedSafeData}</code>
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
