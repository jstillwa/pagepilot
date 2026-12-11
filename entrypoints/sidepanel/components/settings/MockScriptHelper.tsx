import { useEffect, useState } from 'preact/hooks';
import { isValidMockScript } from '../../../../src/llm/types';
import { getErrorMessage } from '../../../../src/shared/errors';
import { loadMockScriptOverride, saveMockScriptOverride } from '../../storage';

export interface MockScriptHelperProps {
  onFeedback: (kind: 'ok' | 'err', text: string) => void;
}

export function MockScriptHelper({ onFeedback }: MockScriptHelperProps) {
  const [localMockJson, setLocalMockJson] = useState('');

  useEffect(() => {
    let cancelled = false;
    void loadMockScriptOverride().then((script) => {
      if (!cancelled) {
        setLocalMockJson(script ? JSON.stringify(script, null, 2) : '');
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleApplyMockScript = async () => {
    try {
      const trimmed = localMockJson.trim();
      if (!trimmed) {
        await saveMockScriptOverride(null);
        onFeedback(
          'ok',
          'Cleared custom mock script (using default demo turns).',
        );
        return;
      }
      const parsed: unknown = JSON.parse(trimmed);
      if (!isValidMockScript(parsed)) {
        onFeedback(
          'err',
          'Mock script JSON must have a non-empty "turns" array.',
        );
        return;
      }
      await saveMockScriptOverride(parsed);
      onFeedback('ok', `Saved mock script (${parsed.turns.length} turn(s)).`);
    } catch (err) {
      onFeedback(
        'err',
        getErrorMessage(err, 240, 'Could not save mock script.'),
      );
    }
  };

  return (
    <div className="mock-helper" data-testid="mock-script-helper">
      <label className="field">
        <span>Mock Script JSON (Session-Only Test/Demo)</span>
        <textarea
          className="input textarea"
          rows={4}
          value={localMockJson}
          onInput={(e) => setLocalMockJson(e.currentTarget.value)}
          placeholder='{"turns":[{"toolCalls":[{"name":"read_page","arguments":{}}]}]}'
          data-testid="mock-script-input"
        />
      </label>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        onClick={() => void handleApplyMockScript()}
        data-testid="save-mock-script-btn"
      >
        Apply Mock Script
      </button>
    </div>
  );
}
