import type { LlmProviderTarget } from './types';

export function collectTargetSecrets(target: LlmProviderTarget): string[] {
  const secrets: string[] = [];
  if (target.apiKey && target.apiKey.length > 0) {
    secrets.push(target.apiKey);
  }
  if (target.headers) {
    for (const value of Object.values(target.headers)) {
      if (typeof value === 'string' && value.length > 0) {
        secrets.push(value);
      }
    }
  }
  return secrets;
}

export function redactSecrets(
  text: string,
  extraSecrets: readonly (string | undefined)[] = [],
): string {
  let sanitized = text;
  const nonEmptySecrets = extraSecrets
    .filter((s): s is string => typeof s === 'string' && s.length > 0)
    .sort((a, b) => b.length - a.length);

  for (const secret of nonEmptySecrets) {
    if (secret.length >= 3) {
      sanitized = sanitized.replaceAll(secret, '[REDACTED]');
    } else if (sanitized.includes(secret)) {
      // A 1-2 character secret cannot be safely substring-replaced across prose,
      // so suppress the raw detail completely rather than risk echoing it.
      return '[redacted upstream detail]';
    }
  }

  return sanitized
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{6,}/g, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{10,}/g, '[REDACTED]')
    .replace(
      /([?&][^=&\s]*(?:key|token|secret|password|auth|sig)[^=&\s]*=)[^&\s]+/gi,
      '$1[REDACTED]',
    );
}
