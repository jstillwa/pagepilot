import { type Browser, browser } from 'wxt/browser';
import { isLoopbackHost } from '../net/url-kernel';
import { normalizeProviderBaseUrl } from '../providers/registry';
import { getErrorMessage } from '../shared/errors';

export const OLLAMA_ORIGIN_STRIP_RULE_ID = 9001;
const DEFAULT_OLLAMA_ORIGINS = 'chrome-extension://*,moz-extension://*';
export const OLLAMA_SERVE_COMMAND = `OLLAMA_ORIGINS="${DEFAULT_OLLAMA_ORIGINS}" ollama serve`;

export interface OllamaDnrResult {
  applied: boolean;
  ruleId: number;
  urlFilter: string;
  fallbackHint: string;
  error?: string;
}

export interface DeclarativeNetRequestLike {
  updateDynamicRules(options: {
    removeRuleIds?: number[];
    addRules?: Browser.declarativeNetRequest.Rule[];
  }): Promise<void>;
}

export interface RuntimeLike {
  getURL(path: string): string;
}

function getDnrUpdater(
  dnr: DeclarativeNetRequestLike | undefined,
): DeclarativeNetRequestLike | null {
  return dnr && typeof dnr.updateDynamicRules === 'function' ? dnr : null;
}

export function getOllamaOriginsHint(extensionOrigin?: string): string {
  const originsValue =
    extensionOrigin &&
    /^(chrome-extension|moz-extension):\/\/[A-Za-z0-9._-]+$/.test(
      extensionOrigin,
    )
      ? `${extensionOrigin},${DEFAULT_OLLAMA_ORIGINS}`
      : DEFAULT_OLLAMA_ORIGINS;

  return [
    'Ollama blocked the browser extension request (HTTP 403).',
    `Start or configure Ollama with OLLAMA_ORIGINS="${originsValue}"`,
    'Examples:',
    `  macOS/Linux: OLLAMA_ORIGINS="${originsValue}" ollama serve`,
    `  systemd:     Environment="OLLAMA_ORIGINS=${originsValue}"`,
  ].join('\n');
}

function extractExtensionInitiatorDomain(
  extensionOriginOrUrl?: string,
): string {
  const raw = extensionOriginOrUrl ?? browser.runtime.getURL('/');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Extension origin is not a valid URL.');
  }
  if (
    parsed.protocol !== 'chrome-extension:' &&
    parsed.protocol !== 'moz-extension:' &&
    parsed.protocol !== 'extension:'
  ) {
    throw new Error(
      `Unsupported extension initiator protocol "${parsed.protocol}".`,
    );
  }
  if (!parsed.hostname) {
    throw new Error('Extension origin must include a hostname.');
  }
  return parsed.hostname;
}

function buildOllamaRuleSpec(
  baseUrl = 'http://localhost:11434/v1',
  ruleId = OLLAMA_ORIGIN_STRIP_RULE_ID,
  extensionOrigin?: string,
): { rule: Browser.declarativeNetRequest.Rule; urlFilter: string } {
  if (!Number.isInteger(ruleId) || ruleId < 1) {
    throw new Error('DNR rule ID must be an integer >= 1.');
  }

  const parsed = new URL(normalizeProviderBaseUrl(baseUrl));
  if (!isLoopbackHost(parsed.hostname)) {
    throw new Error(
      `Refusing to strip Origin header for non-loopback host "${parsed.hostname}".`,
    );
  }

  const urlFilter = `|${parsed.origin}/*`;
  const rule: Browser.declarativeNetRequest.Rule = {
    id: ruleId,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [{ header: 'Origin', operation: 'remove' }],
    },
    condition: {
      urlFilter,
      initiatorDomains: [extractExtensionInitiatorDomain(extensionOrigin)],
      resourceTypes: ['xmlhttprequest'],
    },
  };
  return { rule, urlFilter };
}

export function buildOllamaOriginStripRule(
  baseUrl = 'http://localhost:11434/v1',
  ruleId = OLLAMA_ORIGIN_STRIP_RULE_ID,
  extensionOrigin?: string,
): Browser.declarativeNetRequest.Rule {
  return buildOllamaRuleSpec(baseUrl, ruleId, extensionOrigin).rule;
}

export async function installOllamaOriginStripRule(
  deps: {
    declarativeNetRequest?: DeclarativeNetRequestLike;
    runtime: RuntimeLike;
  },
  baseUrl = 'http://localhost:11434/v1',
  options: { ruleId?: number; extensionOrigin?: string } = {},
): Promise<OllamaDnrResult> {
  const ruleId = options.ruleId ?? OLLAMA_ORIGIN_STRIP_RULE_ID;
  const extensionUrl = options.extensionOrigin ?? deps.runtime.getURL('/');
  const { rule, urlFilter } = buildOllamaRuleSpec(
    baseUrl,
    ruleId,
    extensionUrl,
  );
  const fallbackHint = getOllamaOriginsHint(options.extensionOrigin);
  const dnr = getDnrUpdater(deps.declarativeNetRequest);

  if (!dnr) {
    return {
      applied: false,
      ruleId,
      urlFilter,
      fallbackHint,
      error: 'declarativeNetRequest.updateDynamicRules is unavailable.',
    };
  }

  try {
    await dnr.updateDynamicRules({
      removeRuleIds: [ruleId],
      addRules: [rule],
    });
    return { applied: true, ruleId, urlFilter, fallbackHint };
  } catch (err) {
    return {
      applied: false,
      ruleId,
      urlFilter,
      fallbackHint,
      error:
        getErrorMessage(err, 200, 'Operation failed') || 'Operation failed',
    };
  }
}

export async function removeOllamaOriginStripRule(
  declarativeNetRequest?: DeclarativeNetRequestLike,
  ruleId = OLLAMA_ORIGIN_STRIP_RULE_ID,
): Promise<boolean> {
  const dnr = getDnrUpdater(declarativeNetRequest);
  if (!dnr) {
    return false;
  }
  try {
    await dnr.updateDynamicRules({ removeRuleIds: [ruleId] });
    return true;
  } catch {
    return false;
  }
}
