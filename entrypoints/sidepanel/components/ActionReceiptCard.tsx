import { useState } from 'preact/hooks';
import type { CheckpointToolReceipt } from '../../../src/agent/session-store';

export interface ActionReceiptCardProps {
  receipt: CheckpointToolReceipt;
}

export function ActionReceiptCard({ receipt }: ActionReceiptCardProps) {
  const [expanded, setExpanded] = useState(false);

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
        <span className="receipt-summary">{receipt.summary}</span>
        <span className="receipt-chevron" aria-hidden="true">
          {expanded ? '▾' : '▸'}
        </span>
      </button>

      {expanded ? (
        <div className="receipt-details" data-testid="receipt-details">
          <div className="receipt-meta">
            <span>Turn {receipt.turn}</span>
            {receipt.errorCode ? (
              <span className="badge badge-danger">{receipt.errorCode}</span>
            ) : null}
            <span>{new Date(receipt.timestamp).toLocaleTimeString()}</span>
          </div>
          {receipt.data !== undefined ? (
            <pre className="receipt-json">
              <code>{JSON.stringify(receipt.data, null, 2)}</code>
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
