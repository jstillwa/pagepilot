import type { DialogEvent } from '../driver/types';

export interface DialogGuardInstallOptions {
  maxLogSize?: number;
}

export interface DialogGuardInstallResult {
  installed: boolean;
  alreadyInstalled: boolean;
}

interface DialogGuardState {
  active: boolean;
  maxLogSize: number;
  events: DialogEvent[];
  originalAlert: ((message?: unknown) => void) | undefined;
  originalConfirm: ((message?: unknown) => boolean) | undefined;
  originalPrompt:
    | ((message?: unknown, defaultText?: string) => string | null)
    | undefined;
}

interface GuardHost {
  __byokDialogGuard?: DialogGuardState;
  alert?: (message?: unknown) => void;
  confirm?: (message?: unknown) => boolean;
  prompt?: (message?: unknown, defaultText?: string) => string | null;
}

/**
 * Self-contained MAIN-world function injected at document_start / attach time
 * on active agent tabs so synchronous alert/confirm/prompt never deadlock
 * scripting.executeScript. Confirm returns false and prompt returns null so
 * destructive confirmations are never auto-accepted.
 */
export function installDialogGuard(
  options?: DialogGuardInstallOptions,
): DialogGuardInstallResult {
  const host = globalThis as unknown as GuardHost;
  const maxLogSize =
    typeof options?.maxLogSize === 'number' && options.maxLogSize > 0
      ? Math.floor(options.maxLogSize)
      : 50;

  const existing = host.__byokDialogGuard;
  if (existing) {
    existing.active = true;
    existing.maxLogSize = maxLogSize;
    return { installed: true, alreadyInstalled: true };
  }

  const state: DialogGuardState = {
    active: true,
    maxLogSize,
    events: [],
    originalAlert:
      typeof host.alert === 'function' ? host.alert.bind(host) : undefined,
    originalConfirm:
      typeof host.confirm === 'function' ? host.confirm.bind(host) : undefined,
    originalPrompt:
      typeof host.prompt === 'function' ? host.prompt.bind(host) : undefined,
  };

  const pushEvent = (event: DialogEvent) => {
    state.events.push(event);
    if (state.events.length > state.maxLogSize) {
      state.events.splice(0, state.events.length - state.maxLogSize);
    }
  };

  const sanitizeDialogText = (raw: unknown): string => {
    if (raw === undefined || raw === null) return '';
    let text = String(raw);
    // Redact sensitive URL query parameters (token, key, secret, auth, code, password, session, sig).
    text = text.replace(
      /([?&](?:token|key|secret|auth|code|password|passwd|session|sig)=)([^&\s]+)/gi,
      '$1[REDACTED]',
    );
    // Redact Bearer / Basic auth tokens if embedded in dialog text.
    text = text.replace(
      /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
      '$1 [REDACTED]',
    );
    return text.slice(0, 500);
  };

  host.__byokDialogGuard = state;

  host.alert = (message?: unknown) => {
    if (!state.active) {
      state.originalAlert?.(message);
      return;
    }
    pushEvent({
      kind: 'alert',
      message: sanitizeDialogText(message),
      returnValue: false,
      timestamp: Date.now(),
    });
  };

  host.confirm = (message?: unknown): boolean => {
    if (!state.active) {
      return state.originalConfirm ? state.originalConfirm(message) : false;
    }
    pushEvent({
      kind: 'confirm',
      message: sanitizeDialogText(message),
      returnValue: false,
      timestamp: Date.now(),
    });
    return false;
  };

  host.prompt = (message?: unknown, defaultText?: string): string | null => {
    if (!state.active) {
      return state.originalPrompt
        ? state.originalPrompt(message, defaultText)
        : null;
    }
    const hasDefault =
      defaultText !== undefined &&
      defaultText !== null &&
      String(defaultText).length > 0;
    pushEvent({
      kind: 'prompt',
      message: sanitizeDialogText(message),
      ...(hasDefault ? { defaultValue: '[REDACTED]' } : {}),
      returnValue: null,
      timestamp: Date.now(),
    });
    return null;
  };

  return { installed: true, alreadyInstalled: false };
}

/**
 * Self-contained MAIN-world function to drain logged dialog events from the
 * active session guard.
 */
export function readAndClearDialogEvents(): DialogEvent[] {
  const host = globalThis as unknown as GuardHost;
  const state = host.__byokDialogGuard;
  if (!state || state.events.length === 0) {
    return [];
  }
  const drained = state.events.slice();
  state.events.length = 0;
  return drained;
}

/**
 * Self-contained MAIN-world function to restore original dialog handlers when a
 * tab is detached from the agent session.
 */
export function uninstallDialogGuard(): boolean {
  const host = globalThis as unknown as GuardHost;
  const state = host.__byokDialogGuard;
  if (!state) {
    return false;
  }
  state.active = false;
  if (state.originalAlert) {
    host.alert = state.originalAlert;
  }
  if (state.originalConfirm) {
    host.confirm = state.originalConfirm;
  }
  if (state.originalPrompt) {
    host.prompt = state.originalPrompt;
  }
  delete host.__byokDialogGuard;
  return true;
}
