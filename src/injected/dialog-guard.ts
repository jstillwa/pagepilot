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
  alertDesc: PropertyDescriptor | undefined;
  confirmDesc: PropertyDescriptor | undefined;
  promptDesc: PropertyDescriptor | undefined;
}

interface GuardHost {
  [key: symbol]: DialogGuardState | undefined;
  alert?: (message?: unknown) => void;
  confirm?: (message?: unknown) => boolean;
  prompt?: (message?: unknown, defaultText?: string) => string | null;
}

/**
 * Self-contained MAIN-world function injected at document_start / attach time
 * on active agent tabs so synchronous alert/confirm/prompt never deadlock
 * scripting.executeScript. Confirm returns false and prompt returns null so
 * destructive confirmations are never auto-accepted.
 *
 * Uses Symbol.for inside each exported function (no module closures) so
 * Function.prototype.toString() serializes cleanly in world: 'MAIN'.
 */
export function installDialogGuard(
  options?: DialogGuardInstallOptions,
): DialogGuardInstallResult {
  const guardSymbol = Symbol.for('byok.dialogGuard');
  const host = globalThis as unknown as GuardHost;
  const maxLogSize =
    typeof options?.maxLogSize === 'number' && options.maxLogSize > 0
      ? Math.floor(options.maxLogSize)
      : 50;

  const existing = host[guardSymbol];
  if (existing) {
    existing.active = true;
    existing.maxLogSize = maxLogSize;
    return { installed: true, alreadyInstalled: true };
  }

  const state: DialogGuardState = {
    active: true,
    maxLogSize,
    events: [],
    originalAlert: typeof host.alert === 'function' ? host.alert : undefined,
    originalConfirm:
      typeof host.confirm === 'function' ? host.confirm : undefined,
    originalPrompt: typeof host.prompt === 'function' ? host.prompt : undefined,
    alertDesc: Object.getOwnPropertyDescriptor(host, 'alert'),
    confirmDesc: Object.getOwnPropertyDescriptor(host, 'confirm'),
    promptDesc: Object.getOwnPropertyDescriptor(host, 'prompt'),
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
    text = text.replace(
      /([?&](?:token|access_token|refresh_token|id_token|auth_token|key|api_key|apikey|secret|client_secret|auth|code|password|passwd|pass|pwd|session|session_id|sid|sig|signature|[a-z0-9_]+_key)=)([^&\s]+)/gi,
      '$1[REDACTED]',
    );
    text = text.replace(
      /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
      '$1 [REDACTED]',
    );
    text = text.replace(
      /(?<![?&])\b(password|passwd|passphrase|passcode|pin|secret|token|otp|totp|cvv|cvc|csc|api[_ -]?key|auth[_ -]?code|verification[_ -]?code|credential|recovery|seed|private[_ -]?key)\b\s*(?:is\b|:|=)[^\r\n]*/gi,
      '$1: [REDACTED]',
    );
    return text.slice(0, 500);
  };

  Object.defineProperty(host, guardSymbol, {
    value: state,
    configurable: true,
    enumerable: false,
    writable: false,
  });

  host.alert = (message?: unknown) => {
    if (!state.active) {
      state.originalAlert?.call(host, message);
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
      return state.originalConfirm
        ? state.originalConfirm.call(host, message)
        : false;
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
        ? state.originalPrompt.call(host, message, defaultText)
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
  const guardSymbol = Symbol.for('byok.dialogGuard');
  const host = globalThis as unknown as GuardHost;
  const state = host[guardSymbol];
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
  const guardSymbol = Symbol.for('byok.dialogGuard');
  const host = globalThis as unknown as GuardHost;
  const state = host[guardSymbol];
  if (!state) {
    return false;
  }
  state.active = false;

  const restoreProp = (
    name: 'alert' | 'confirm' | 'prompt',
    desc: PropertyDescriptor | undefined,
    fallback: unknown,
  ) => {
    if (desc) {
      try {
        Object.defineProperty(host, name, desc);
        return;
      } catch {
        // Fall through to direct assignment if property is non-configurable.
      }
    }
    try {
      delete (host as unknown as Record<string, unknown>)[name];
    } catch {
      if (fallback !== undefined) {
        (host as unknown as Record<string, unknown>)[name] = fallback;
      }
    }
  };

  restoreProp('alert', state.alertDesc, state.originalAlert);
  restoreProp('confirm', state.confirmDesc, state.originalConfirm);
  restoreProp('prompt', state.promptDesc, state.originalPrompt);
  delete (host as unknown as Record<symbol, unknown>)[guardSymbol];
  return true;
}
