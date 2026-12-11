import { useEffect, useRef, useState } from 'preact/hooks';
import {
  getOllamaOriginsHint,
  type HostPermissionManager,
  OLLAMA_SERVE_COMMAND,
} from '../../../../src/permissions/host-permissions';
import type { ProviderId } from '../../../../src/providers/registry';
import { getErrorMessage } from '../../../../src/shared/errors';
import { validateCustomBaseUrl } from '../../storage';

const OLLAMA_ORIGINS_HINT = getOllamaOriginsHint();

export interface OllamaOriginHelperProps {
  providerId: ProviderId;
  defaultBaseUrl: string;
  baseUrlInput: string;
  apiKeyInput: string;
  hostPermissions: HostPermissionManager;
  onPermissionGranted: (granted: boolean) => void;
  onRefreshPermissions: () => Promise<void>;
  onFeedback: (kind: 'ok' | 'err', text: string) => void;
}

export function OllamaOriginHelper({
  providerId,
  defaultBaseUrl,
  baseUrlInput,
  apiKeyInput,
  hostPermissions,
  onPermissionGranted,
  onRefreshPermissions,
  onFeedback,
}: OllamaOriginHelperProps) {
  const [ruleResult, setRuleResult] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [copiedOllama, setCopiedOllama] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setRuleResult(null);
  }, [providerId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const reportRuleError = (err: unknown) => {
    const msg = getErrorMessage(err, 240, 'Could not install DNR rule.');
    setRuleResult({ ok: false, text: msg });
    onFeedback('err', msg);
  };

  const handleInstallOllamaRule = async () => {
    try {
      const trimmedUrl = baseUrlInput.trim();
      const targetUrl = trimmedUrl
        ? validateCustomBaseUrl(trimmedUrl, apiKeyInput.trim() || undefined)
        : defaultBaseUrl;
      const permRes = await hostPermissions.requestProviderPermission(
        providerId,
        targetUrl,
      );
      onPermissionGranted(permRes.granted);
      await onRefreshPermissions();

      if (!permRes.granted) {
        reportRuleError(
          permRes.error ??
            'Localhost host permission was denied; Origin-strip DNR rule was not installed.',
        );
        return;
      }

      const dnrRes =
        await hostPermissions.installOllamaOriginStripRule(targetUrl);
      if (dnrRes.applied) {
        setRuleResult({
          ok: true,
          text: `DNR rule #${dnrRes.ruleId} active for ${dnrRes.urlFilter}.`,
        });
        onFeedback('ok', 'Ollama localhost Origin-strip DNR rule installed.');
      } else {
        reportRuleError(dnrRes.error ?? 'Could not install DNR rule.');
      }
    } catch (err) {
      reportRuleError(err);
    }
  };

  const handleCopyOllamaOrigins = async () => {
    try {
      await navigator.clipboard.writeText(OLLAMA_SERVE_COMMAND);
      setCopiedOllama(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedOllama(false);
      }, 2000);
    } catch {
      onFeedback('err', 'Clipboard write failed; copy the command manually.');
    }
  };

  return (
    <div className="ollama-helper" data-testid="ollama-helper">
      <div className="helper-title">Local Model Origin Helper</div>
      <p className="helper-desc">
        Local servers reject extension origins unless localhost access and an
        Origin-stripping DNR rule (or <code>OLLAMA_ORIGINS</code>) are
        configured.
      </p>
      <div className="btn-row">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void handleInstallOllamaRule()}
          data-testid="install-ollama-dnr-btn"
        >
          Enable Localhost Origin-Strip Rule
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void handleCopyOllamaOrigins()}
          data-testid="copy-ollama-origins-btn"
        >
          {copiedOllama ? 'Copied!' : 'Copy OLLAMA_ORIGINS'}
        </button>
      </div>
      {ruleResult ? (
        <p
          className={`helper-status ${ruleResult.ok ? '' : 'helper-status-err'}`}
          role={ruleResult.ok ? 'status' : 'alert'}
          data-testid="ollama-rule-status"
        >
          {ruleResult.text}
        </p>
      ) : null}
      <pre className="code-block">
        <code>{OLLAMA_ORIGINS_HINT}</code>
      </pre>
    </div>
  );
}
