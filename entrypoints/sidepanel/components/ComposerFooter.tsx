import { useState } from 'preact/hooks';
import type { AgentMode } from '../../../src/driver/types';
import { getProviderProfile } from '../../../src/providers/registry';
import type { SidePanelUiSettings } from '../storage';

export interface ComposerRunnerProps {
  mode: AgentMode;
  isRunning: boolean;
  handleStartRun: (goal: string) => boolean;
  handleStopRun: () => void;
}

export interface ComposerFooterProps {
  settings: SidePanelUiSettings;
  runner: ComposerRunnerProps;
}

export function ComposerFooter({ settings, runner }: ComposerFooterProps) {
  const { mode, isRunning, handleStartRun, handleStopRun } = runner;
  const providerName = getProviderProfile(settings.providerId).name;
  const [goalInput, setGoalInput] = useState('');

  const submitGoal = () => {
    if (handleStartRun(goalInput)) {
      setGoalInput('');
    }
  };

  return (
    <footer
      className={`composer-footer ${mode === 'act' ? 'composer-act' : 'composer-read'}`}
      data-testid="composer-footer"
    >
      <form
        className="composer-form"
        onSubmit={(e) => {
          e.preventDefault();
          submitGoal();
        }}
      >
        <textarea
          className="input composer-input"
          rows={2}
          aria-label={
            mode === 'read'
              ? 'Ask about this page in Read-only mode'
              : 'Describe browser action task in Act mode'
          }
          placeholder={
            mode === 'read'
              ? 'Ask about this page (Read-only mode)...'
              : 'Describe task to execute on this page (Act mode)...'
          }
          value={goalInput}
          onInput={(e) => setGoalInput(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
              e.preventDefault();
              submitGoal();
            }
          }}
          disabled={isRunning}
          data-testid="goal-input"
        />
        <div className="composer-controls">
          <div className="composer-meta">
            <span
              className={`badge ${mode === 'act' ? 'badge-act' : 'badge-info'}`}
              data-testid="composer-mode-badge"
            >
              {mode === 'act' ? 'Act Armed' : 'Read-Only'}
            </span>
            <span className="provider-chip">
              {providerName} · {settings.model}
            </span>
          </div>
          <div className="btn-row">
            {isRunning ? (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={handleStopRun}
              >
                Stop
              </button>
            ) : (
              <button
                type="submit"
                className={`btn btn-sm ${mode === 'act' ? 'btn-act' : 'btn-primary'}`}
                disabled={goalInput.trim().length === 0}
                data-testid="run-goal-btn"
              >
                {mode === 'act' ? 'Run (Act)' : 'Ask (Read)'}
              </button>
            )}
          </div>
        </div>
      </form>
    </footer>
  );
}
