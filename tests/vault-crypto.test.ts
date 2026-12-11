import { describe, expect, it } from 'vitest';
import {
  createEncryptedVault,
  decryptVaultJson,
  decryptVaultText,
  decryptWithKey,
  deriveVaultKey,
  encryptVaultJson,
  encryptVaultText,
  encryptWithKey,
  generateSalt,
  IV_BYTES,
  openEncryptedVault,
  PBKDF2_ITERATIONS,
  SALT_BYTES,
  sealEncryptedVault,
  VAULT_CIPHER,
  VAULT_ENVELOPE_VERSION,
  VAULT_KDF,
  VaultCorruptError,
  VaultWrongPassphraseError,
} from '../src/vault/crypto';

function decodeBase64Bytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

describe('WS-2 WebCrypto vault crypto (INV-004)', () => {
  it('derives a non-extractable AES-256-GCM key using PBKDF2 SHA-256', async () => {
    const salt = generateSalt();
    expect(salt.byteLength).toBe(SALT_BYTES);

    const key = await deriveVaultKey('correct-horse-battery-staple', salt);
    expect(key.extractable).toBe(false);
    expect(key.type).toBe('secret');
    expect(key.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 });
    expect(key.usages).toEqual(expect.arrayContaining(['encrypt', 'decrypt']));

    await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow();
  });

  it('round-trips text and JSON payloads with expected envelope metadata', async () => {
    const payload = {
      credentials: {
        openai: { providerId: 'openai-responses', apiKey: 'sk-test-123456' },
        anthropic: { providerId: 'anthropic', apiKey: 'sk-ant-unicode-✓' },
      },
    };

    const envelope = await encryptVaultJson(payload, 'hunter2-strong');
    expect(envelope.version).toBe(VAULT_ENVELOPE_VERSION);
    expect(envelope.kdf).toBe(VAULT_KDF);
    expect(envelope.iterations).toBe(PBKDF2_ITERATIONS);
    expect(envelope.cipher).toBe(VAULT_CIPHER);
    expect(decodeBase64Bytes(envelope.salt).byteLength).toBe(SALT_BYTES);
    expect(decodeBase64Bytes(envelope.iv).byteLength).toBe(IV_BYTES);

    const serialized = JSON.stringify(envelope);
    expect(serialized).not.toContain('sk-test-123456');
    expect(serialized).not.toContain('sk-ant-unicode-✓');

    const decrypted = await decryptVaultJson<typeof payload>(
      envelope,
      'hunter2-strong',
    );
    expect(decrypted).toEqual(payload);
  });

  it('rejects wrong or empty passphrases with VaultWrongPassphraseError', async () => {
    const envelope = await encryptVaultText(
      'secret-api-key',
      'right-passphrase',
    );

    await expect(
      decryptVaultText(envelope, 'wrong-passphrase'),
    ).rejects.toBeInstanceOf(VaultWrongPassphraseError);

    await expect(decryptVaultText(envelope, '')).rejects.toBeInstanceOf(
      VaultWrongPassphraseError,
    );
  });

  it('generates a fresh unique 96-bit IV on every encryption', async () => {
    const salt = generateSalt();
    const key = await deriveVaultKey('iv-uniqueness-pass', salt);

    const ivs = new Set<string>();
    for (let i = 0; i < 24; i += 1) {
      const envelope = await encryptWithKey('same-plaintext', key, salt);
      expect(decodeBase64Bytes(envelope.iv).byteLength).toBe(IV_BYTES);
      ivs.add(envelope.iv);
    }
    expect(ivs.size).toBe(24);

    const envA = await encryptVaultText('same-plaintext', 'same-passphrase');
    const envB = await encryptVaultText('same-plaintext', 'same-passphrase');
    expect(envA.salt).not.toBe(envB.salt);
    expect(envA.iv).not.toBe(envB.iv);
    expect(envA.ciphertext).not.toBe(envB.ciphertext);
  });

  it('rejects malformed or tampered envelopes with VaultCorruptError', async () => {
    const valid = await encryptVaultText('hello', 'pass-123');

    await expect(decryptVaultText(null, 'pass-123')).rejects.toBeInstanceOf(
      VaultCorruptError,
    );
    await expect(
      decryptVaultText({ ...valid, version: 99 }, 'pass-123'),
    ).rejects.toBeInstanceOf(VaultCorruptError);
    await expect(
      decryptVaultText({ ...valid, kdf: 'MD5' }, 'pass-123'),
    ).rejects.toBeInstanceOf(VaultCorruptError);
    await expect(
      decryptVaultText({ ...valid, iterations: 100 }, 'pass-123'),
    ).rejects.toBeInstanceOf(VaultCorruptError);
    await expect(
      decryptVaultText({ ...valid, salt: 'AAAA' }, 'pass-123'),
    ).rejects.toBeInstanceOf(VaultCorruptError);
    await expect(
      decryptVaultText({ ...valid, iv: 'AAAA' }, 'pass-123'),
    ).rejects.toBeInstanceOf(VaultCorruptError);
    await expect(
      decryptVaultText({ ...valid, ciphertext: 'not!valid!b64' }, 'pass-123'),
    ).rejects.toBeInstanceOf(VaultCorruptError);
    await expect(
      decryptVaultText({ ...valid, ciphertext: 'AAAA' }, 'pass-123'),
    ).rejects.toBeInstanceOf(VaultCorruptError);

    // Valid-length ciphertext tampering fails GCM auth tag check.
    const ctBytes = decodeBase64Bytes(valid.ciphertext);
    ctBytes[0] = (ctBytes[0] ?? 0) ^ 0xff;
    const tamperedCt = btoa(String.fromCharCode(...ctBytes));
    await expect(
      decryptVaultText({ ...valid, ciphertext: tamperedCt }, 'pass-123'),
    ).rejects.toBeInstanceOf(VaultWrongPassphraseError);
  });

  it('throws VaultCorruptError when decrypted plaintext is invalid JSON', async () => {
    const salt = generateSalt();
    const key = await deriveVaultKey('json-check-pass', salt);
    const envelope = await encryptWithKey('{not-json', key, salt);

    await expect(decryptWithKey(envelope, key)).resolves.toBe('{not-json');
    await expect(
      decryptVaultJson(envelope, 'json-check-pass'),
    ).rejects.toBeInstanceOf(VaultCorruptError);
  });

  it('supports VaultKeyContext lifecycle via createEncryptedVault, openEncryptedVault, and sealEncryptedVault', async () => {
    const initial = { credentials: { openai: { apiKey: 'sk-first' } } };
    const { envelope, keyContext } = await createEncryptedVault(
      initial,
      'ctx-pass',
    );
    expect(keyContext.iterations).toBe(PBKDF2_ITERATIONS);
    expect(keyContext.salt.byteLength).toBe(SALT_BYTES);

    const opened = await openEncryptedVault<typeof initial>(
      envelope,
      'ctx-pass',
    );
    expect(opened.data).toEqual(initial);

    const updated = { credentials: { openai: { apiKey: 'sk-second' } } };
    const resealed = await sealEncryptedVault(updated, opened.keyContext);
    const reopened = await openEncryptedVault<typeof updated>(
      resealed,
      'ctx-pass',
    );
    expect(reopened.data).toEqual(updated);
  });
});
