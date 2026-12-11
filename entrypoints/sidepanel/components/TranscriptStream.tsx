import { useEffect, useRef } from 'preact/hooks';
import type { HitlDecision } from '../../../src/agent/orchestrator';
import type { AgentMode } from '../../../src/driver/types';
import { getProviderProfile } from '../../../src/providers/registry';
import type { SidePanelUiSettings } from '../storage';
import type { TranscriptItem } from '../transcript';
import { ActionReceiptCard } from './ActionReceiptCard';
import { HitlCard } from './HitlCard';
import { SafeMarkdown } from './SafeMarkdown';

export interface TranscriptStreamRunnerProps {
  transcript: readonly TranscriptItem[];
  mode: AgentMode;
  handleHitlResolve: (requestId: string, decision: HitlDecision) => void;
}

export interface TranscriptStreamProps {
  settings: SidePanelUiSettings;
  runner: TranscriptStreamRunnerProps;
}

function renderTranscriptItem(
  item: TranscriptItem,
  onHitlResolve: (requestId: string, decision: HitlDecision) => void,
) {
  switch (item.kind) {
    case 'user':
      return (
        <div key={item.id} className="msg msg-user">
          <div className="msg-label">You</div>
          <div className="msg-body">{item.text}</div>
        </div>
      );

    case 'assistant':
      return (
        <div
          key={item.id}
          className="msg msg-assistant"
          data-testid="assistant-message"
        >
          <div className="msg-label">
            Agent {item.streaming ? '(streaming...)' : ''}
          </div>
          {item.reasoning ? (
            <details className="reasoning-block">
              <summary>Reasoning</summary>
              <pre className="reasoning-text">{item.reasoning}</pre>
            </details>
          ) : null}
          <SafeMarkdown text={item.text} />
        </div>
      );

    case 'tool_pending':
      return (
        <div
          key={item.id}
          className="tool-pending"
          data-testid={`pending-${item.tool}`}
        >
          Running <code>{item.tool}</code>...
        </div>
      );

    case 'receipt':
      return <ActionReceiptCard key={item.id} receipt={item.receipt} />;

    case 'hitl':
      return (
        <HitlCard
          key={item.id}
          request={item.request}
          resolution={item.resolution}
          onResolve={onHitlResolve}
        />
      );

    case 'notice':
      return (
        <div
          key={item.id}
          className={`notice notice-${item.tone}`}
          role={item.tone === 'err' ? 'alert' : 'status'}
          data-testid={`notice-${item.tone}`}
        >
          <div>{item.text}</div>
          {item.detail ? (
            <pre className="notice-detail">{item.detail}</pre>
          ) : null}
        </div>
      );
  }
}

export function TranscriptStream({ settings, runner }: TranscriptStreamProps) {
  const { transcript, mode, handleHitlResolve } = runner;
  const providerName = getProviderProfile(settings.providerId).name;
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const prefersReducedMotion =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    transcriptEndRef.current?.scrollIntoView?.({
      behavior: prefersReducedMotion ? 'auto' : 'smooth',
    });
  }, [transcript.length]);

  return (
    <section
      className="transcript-stream"
      aria-labelledby="transcript-heading"
      data-testid="transcript-stream"
    >
      <h2 id="transcript-heading" className="sr-only">
        Agent Transcript
      </h2>

      {transcript.length === 0 ? (
        <div className="empty-state">
          <p className="empty-title">
            Ready on <strong>{providerName}</strong> ({settings.model})
          </p>
          <p className="empty-sub">
            Currently in <code>{mode}</code> mode. Ask a question to inspect
            this page, or switch to <code>Act</code> to interact with form
            controls.
          </p>
        </div>
      ) : null}

      {transcript.map((item) => renderTranscriptItem(item, handleHitlResolve))}

      <div ref={transcriptEndRef} />
    </section>
  );
}
