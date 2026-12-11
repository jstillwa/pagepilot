import {
  canonicalizeHttpUrl,
  isAlwaysBlockedHost,
  isRestrictedBrowserStore,
} from '../net/url-kernel';
import { CodedError } from '../shared/errors';

export class RestrictedSurfaceError extends CodedError<'RESTRICTED_SURFACE'> {
  constructor(message: string) {
    super('RESTRICTED_SURFACE', message);
  }
}

export class DriverPermissionError extends CodedError<'PERMISSION_DENIED'> {
  constructor(message: string) {
    super('PERMISSION_DENIED', message);
  }
}

export class TabNotActiveError extends CodedError<'TAB_NOT_ACTIVE'> {
  constructor(message: string) {
    super('TAB_NOT_ACTIVE', message);
  }
}

export function assertAllowedPageUrl(rawUrl: string): void {
  const outcome = canonicalizeHttpUrl(rawUrl);
  if (!outcome.ok) {
    throw new RestrictedSurfaceError(outcome.detail);
  }

  const restrictedStore = isRestrictedBrowserStore(
    outcome.hostname,
    outcome.pathname,
  );
  if (restrictedStore) {
    throw new RestrictedSurfaceError(
      `Restricted browser store surface "${restrictedStore}" is blocked.`,
    );
  }

  if (isAlwaysBlockedHost(outcome.hostname)) {
    throw new RestrictedSurfaceError(
      `Restricted host "${outcome.hostname}" is blocked.`,
    );
  }
}

export function isUrlAllowed(rawUrl: string): boolean {
  try {
    assertAllowedPageUrl(rawUrl);
    return true;
  } catch {
    return false;
  }
}

export function isPermissionErrorMessage(message: string): boolean {
  return /permission|cannot access|missing host|not allowed|host permission/i.test(
    message,
  );
}

export function parseFrameIdFromRef(ref?: string): number {
  const match = ref ? /^f(\d+)_e\d+$/.exec(ref) : null;
  return match?.[1] ? Number.parseInt(match[1], 10) : 0;
}
