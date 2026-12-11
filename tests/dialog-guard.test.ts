import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  installDialogGuard,
  readAndClearDialogEvents,
  uninstallDialogGuard,
} from '../src/injected/dialog-guard';

describe('world:MAIN dialog guard (src/injected/dialog-guard.ts)', () => {
  const host = globalThis as unknown as {
    alert: (m?: unknown) => void;
    confirm: (m?: unknown) => boolean;
    prompt: (m?: unknown, d?: string) => string | null;
  };

  let origAlert: typeof host.alert;
  let origConfirm: typeof host.confirm;
  let origPrompt: typeof host.prompt;

  beforeEach(() => {
    uninstallDialogGuard();
    origAlert = vi.fn();
    origConfirm = vi.fn(() => true);
    origPrompt = vi.fn(() => 'original-answer');
    host.alert = origAlert;
    host.confirm = origConfirm;
    host.prompt = origPrompt;
  });

  afterEach(() => {
    uninstallDialogGuard();
  });

  it('intercepts alert/confirm/prompt without auto-confirming destructive confirms', () => {
    const first = installDialogGuard();
    expect(first).toEqual({ installed: true, alreadyInstalled: false });

    const second = installDialogGuard();
    expect(second).toEqual({ installed: true, alreadyInstalled: true });

    host.alert('Session expiring for https://x.test/?token=rawsecret123');
    const confirmResult = host.confirm('Delete entire workspace?');
    const promptResult = host.prompt(
      'Type YES to confirm',
      'synthetic-secret-123',
    );
    const promptNoDefault = host.prompt('Enter display name');

    expect(confirmResult).toBe(false);
    expect(promptResult).toBeNull();
    expect(promptNoDefault).toBeNull();
    expect(origAlert).not.toHaveBeenCalled();
    expect(origConfirm).not.toHaveBeenCalled();
    expect(origPrompt).not.toHaveBeenCalled();

    const events = readAndClearDialogEvents();
    expect(events).toHaveLength(4);
    expect(events[0]).toMatchObject({
      kind: 'alert',
      message: 'Session expiring for https://x.test/?token=[REDACTED]',
      returnValue: false,
    });
    expect(events[1]).toMatchObject({
      kind: 'confirm',
      message: 'Delete entire workspace?',
      returnValue: false,
    });
    expect(events[2]).toMatchObject({
      kind: 'prompt',
      message: 'Type YES to confirm',
      defaultValue: '[REDACTED]',
      returnValue: null,
    });
    expect(events[3]).toMatchObject({
      kind: 'prompt',
      message: 'Enter display name',
      returnValue: null,
    });
    expect('defaultValue' in (events[3] ?? {})).toBe(false);
    expect(JSON.stringify(events)).not.toContain('synthetic-secret-123');
    expect(JSON.stringify(events)).not.toContain('rawsecret123');

    // Drained after read
    expect(readAndClearDialogEvents()).toEqual([]);
  });

  it('caps buffered dialog events and restores original handlers on uninstall', () => {
    installDialogGuard({ maxLogSize: 2 });
    host.alert('one');
    host.alert('two');
    host.alert('three');

    const events = readAndClearDialogEvents();
    expect(events.map((e) => e.message)).toEqual(['two', 'three']);

    expect(uninstallDialogGuard()).toBe(true);
    expect(uninstallDialogGuard()).toBe(false);

    expect(host.confirm('Proceed?')).toBe(true);
    expect(origConfirm).toHaveBeenCalledWith('Proceed?');
  });

  it('stores guard state via non-enumerable Symbol.for, scrubs inline secret assignments, and restores descriptors on uninstall', () => {
    const descBefore = Object.getOwnPropertyDescriptor(host, 'confirm');
    installDialogGuard();

    expect(Object.keys(host)).not.toContain('__byokDialogGuard');
    expect(Object.getOwnPropertyNames(host)).not.toContain('__byokDialogGuard');

    host.alert('Enter password: my-super-secret-value');
    const events = readAndClearDialogEvents();
    expect(events[0]?.message).toBe('Enter password: [REDACTED]');
    expect(JSON.stringify(events)).not.toContain('my-super-secret-value');

    expect(uninstallDialogGuard()).toBe(true);
    expect(Object.getOwnPropertyDescriptor(host, 'confirm')).toEqual(
      descBefore,
    );
  });
});
