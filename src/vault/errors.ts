import { CodedError } from '../shared/errors';

export class VaultWrongPassphraseError extends CodedError<'VAULT_WRONG_PASSPHRASE'> {
  constructor(message = 'Incorrect vault passphrase.') {
    super('VAULT_WRONG_PASSPHRASE', message);
  }
}

export class VaultCorruptError extends CodedError<'VAULT_CORRUPT'> {
  constructor(message = 'Vault payload is corrupt or malformed.') {
    super('VAULT_CORRUPT', message);
  }
}

export class VaultLockedError extends CodedError<'VAULT_LOCKED'> {
  constructor(
    message = 'Vault is locked. Unlock it before accessing credentials.',
  ) {
    super('VAULT_LOCKED', message);
  }
}

export class VaultUninitializedError extends CodedError<'VAULT_UNINITIALIZED'> {
  constructor(message = 'Vault is not initialized. Set a passphrase first.') {
    super('VAULT_UNINITIALIZED', message);
  }
}

export class VaultReauthRequiredError extends CodedError<'VAULT_REAUTH_REQUIRED'> {
  constructor(
    message = 'Vault passphrase re-entry is required to persist credential changes.',
  ) {
    super('VAULT_REAUTH_REQUIRED', message);
  }
}

export class VaultOptInRequiredError extends CodedError<'VAULT_OPT_IN_REQUIRED'> {
  constructor(
    message = 'Unencrypted convenience mode requires explicit user opt-in.',
  ) {
    super('VAULT_OPT_IN_REQUIRED', message);
  }
}

export class VaultLocalAccessLevelError extends CodedError<'VAULT_LOCAL_ACCESS_LEVEL_ERROR'> {
  constructor(
    message = 'Cannot enable unencrypted convenience mode without TRUSTED_CONTEXTS local storage access.',
  ) {
    super('VAULT_LOCAL_ACCESS_LEVEL_ERROR', message);
  }
}
