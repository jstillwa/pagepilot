import { encodeBase64 } from '../shared/base64';
import { isPlainObject } from '../shared/guards';
import { VaultCorruptError, VaultWrongPassphraseError } from './errors';

export { VaultCorruptError, VaultWrongPassphraseError };

export const VAULT_ENVELOPE_VERSION = 1;
export const VAULT_KDF = 'PBKDF2-SHA256';
export const VAULT_CIPHER = 'AES-256-GCM';
export const PBKDF2_ITERATIONS = 600_000;
export const SALT_BYTES = 16;
export const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const MAX_PBKDF2_ITERATIONS = 5_000_000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export interface EncryptedVaultEnvelope {
  version: typeof VAULT_ENVELOPE_VERSION;
  kdf: typeof VAULT_KDF;
  iterations: number;
  cipher: typeof VAULT_CIPHER;
  salt: string;
  iv: string;
  ciphertext: string;
}

export interface VaultKeyContext {
  readonly key: CryptoKey;
  readonly salt: Uint8Array<ArrayBuffer>;
  readonly iterations: number;
}

interface ParsedEncryptedEnvelope {
  version: typeof VAULT_ENVELOPE_VERSION;
  kdf: typeof VAULT_KDF;
  iterations: number;
  cipher: typeof VAULT_CIPHER;
  salt: Uint8Array<ArrayBuffer>;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: Uint8Array<ArrayBuffer>;
}

function getWebCrypto(): Crypto {
  const webCrypto = globalThis.crypto;
  if (!webCrypto?.subtle || !webCrypto.getRandomValues) {
    throw new Error('WebCrypto API is unavailable in this environment.');
  }
  return webCrypto;
}

function decodeEnvelopeBase64(
  value: unknown,
  fieldName: string,
): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string' || value.length === 0) {
    throw new VaultCorruptError(
      `Missing or invalid base64 field: ${fieldName}.`,
    );
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new VaultCorruptError(
      `Malformed base64 encoding in field: ${fieldName}.`,
    );
  }

  let binary: string;
  try {
    binary = atob(value);
  } catch {
    throw new VaultCorruptError(`Failed to decode base64 field: ${fieldName}.`);
  }

  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toArrayBufferBytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(input.byteLength));
  copy.set(input);
  return copy;
}

function buildEnvelopeAad(
  version: number,
  kdf: string,
  iterations: number,
  cipher: string,
): Uint8Array<ArrayBuffer> {
  return toArrayBufferBytes(
    textEncoder.encode(`${version}|${kdf}|${iterations}|${cipher}`),
  );
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(length));
  getWebCrypto().getRandomValues(bytes);
  return bytes;
}

export function generateSalt(): Uint8Array<ArrayBuffer> {
  return randomBytes(SALT_BYTES);
}

export async function deriveVaultKey(
  passphrase: string,
  salt: Uint8Array,
  iterations = PBKDF2_ITERATIONS,
): Promise<CryptoKey> {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new VaultWrongPassphraseError('Passphrase must not be empty.');
  }
  if (salt.byteLength !== SALT_BYTES) {
    throw new VaultCorruptError(
      `Invalid salt length: expected ${SALT_BYTES} bytes.`,
    );
  }
  if (
    !Number.isInteger(iterations) ||
    iterations < PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new VaultCorruptError('Invalid PBKDF2 iteration count.');
  }

  const subtle = getWebCrypto().subtle;
  const keyMaterial = await subtle.importKey(
    'raw',
    toArrayBufferBytes(textEncoder.encode(passphrase)),
    { name: 'PBKDF2' },
    false,
    ['deriveKey'],
  );

  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: toArrayBufferBytes(salt),
      iterations,
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

function parseEncryptedEnvelope(raw: unknown): ParsedEncryptedEnvelope {
  if (!isPlainObject(raw)) {
    throw new VaultCorruptError('Vault envelope must be a non-null object.');
  }
  if (raw.version !== VAULT_ENVELOPE_VERSION) {
    throw new VaultCorruptError('Unsupported vault envelope version.');
  }
  if (raw.kdf !== VAULT_KDF) {
    throw new VaultCorruptError('Unsupported vault key derivation function.');
  }
  if (raw.cipher !== VAULT_CIPHER) {
    throw new VaultCorruptError('Unsupported vault cipher algorithm.');
  }
  if (
    typeof raw.iterations !== 'number' ||
    !Number.isInteger(raw.iterations) ||
    raw.iterations < PBKDF2_ITERATIONS ||
    raw.iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new VaultCorruptError('Invalid vault KDF iteration count.');
  }

  const salt = decodeEnvelopeBase64(raw.salt, 'salt');
  if (salt.byteLength !== SALT_BYTES) {
    throw new VaultCorruptError(
      `Invalid salt length: expected ${SALT_BYTES} bytes.`,
    );
  }

  const iv = decodeEnvelopeBase64(raw.iv, 'iv');
  if (iv.byteLength !== IV_BYTES) {
    throw new VaultCorruptError(
      `Invalid IV length: expected ${IV_BYTES} bytes.`,
    );
  }

  const ciphertext = decodeEnvelopeBase64(raw.ciphertext, 'ciphertext');
  if (ciphertext.byteLength < GCM_TAG_BYTES) {
    throw new VaultCorruptError('Encrypted vault ciphertext is truncated.');
  }

  return {
    version: VAULT_ENVELOPE_VERSION,
    kdf: VAULT_KDF,
    iterations: raw.iterations,
    cipher: VAULT_CIPHER,
    salt,
    iv,
    ciphertext,
  };
}

function parseVaultJson<T>(plaintext: string): T {
  try {
    return JSON.parse(plaintext) as T;
  } catch {
    throw new VaultCorruptError('Decrypted vault payload is not valid JSON.');
  }
}

export async function encryptWithKey(
  plaintext: string,
  key: CryptoKey,
  salt: Uint8Array,
  iterations = PBKDF2_ITERATIONS,
): Promise<EncryptedVaultEnvelope> {
  if (salt.byteLength !== SALT_BYTES) {
    throw new VaultCorruptError(
      `Invalid salt length: expected ${SALT_BYTES} bytes.`,
    );
  }
  const iv = randomBytes(IV_BYTES);
  const aad = buildEnvelopeAad(
    VAULT_ENVELOPE_VERSION,
    VAULT_KDF,
    iterations,
    VAULT_CIPHER,
  );

  const encrypted = await getWebCrypto().subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: aad,
      tagLength: GCM_TAG_BYTES * 8,
    },
    key,
    toArrayBufferBytes(textEncoder.encode(plaintext)),
  );

  return {
    version: VAULT_ENVELOPE_VERSION,
    kdf: VAULT_KDF,
    iterations,
    cipher: VAULT_CIPHER,
    salt: encodeBase64(salt),
    iv: encodeBase64(iv),
    ciphertext: encodeBase64(new Uint8Array(encrypted)),
  };
}

async function decryptParsedWithKey(
  parsed: ParsedEncryptedEnvelope,
  key: CryptoKey,
): Promise<string> {
  const aad = buildEnvelopeAad(
    parsed.version,
    parsed.kdf,
    parsed.iterations,
    parsed.cipher,
  );

  let decrypted: ArrayBuffer;
  try {
    decrypted = await getWebCrypto().subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: parsed.iv,
        additionalData: aad,
        tagLength: GCM_TAG_BYTES * 8,
      },
      key,
      parsed.ciphertext,
    );
  } catch (err) {
    if (
      err !== null &&
      typeof err === 'object' &&
      'name' in err &&
      (err as { name?: unknown }).name === 'OperationError'
    ) {
      throw new VaultWrongPassphraseError();
    }
    throw new VaultCorruptError('Failed to decrypt vault payload.');
  }

  try {
    return textDecoder.decode(new Uint8Array(decrypted));
  } catch {
    throw new VaultCorruptError('Decrypted vault payload is not valid UTF-8.');
  }
}

export async function decryptWithKey(
  envelope: unknown,
  key: CryptoKey,
): Promise<string> {
  return decryptParsedWithKey(parseEncryptedEnvelope(envelope), key);
}

export async function decryptJsonWithKey<T>(
  envelope: unknown,
  key: CryptoKey,
): Promise<T> {
  return parseVaultJson<T>(await decryptWithKey(envelope, key));
}

export async function createEncryptedVault<T>(
  value: T,
  passphrase: string,
): Promise<{ envelope: EncryptedVaultEnvelope; keyContext: VaultKeyContext }> {
  const salt = generateSalt();
  const key = await deriveVaultKey(passphrase, salt, PBKDF2_ITERATIONS);
  const keyContext: VaultKeyContext = {
    key,
    salt,
    iterations: PBKDF2_ITERATIONS,
  };
  const envelope = await sealEncryptedVault(value, keyContext);
  return { envelope, keyContext };
}

export async function openEncryptedVault<T>(
  envelope: unknown,
  passphrase: string,
): Promise<{ data: T; keyContext: VaultKeyContext }> {
  const parsed = parseEncryptedEnvelope(envelope);
  const key = await deriveVaultKey(passphrase, parsed.salt, parsed.iterations);
  const plaintext = await decryptParsedWithKey(parsed, key);
  return {
    data: parseVaultJson<T>(plaintext),
    keyContext: {
      key,
      salt: parsed.salt,
      iterations: parsed.iterations,
    },
  };
}

export async function sealEncryptedVault<T>(
  value: T,
  keyContext: VaultKeyContext,
): Promise<EncryptedVaultEnvelope> {
  return encryptWithKey(
    JSON.stringify(value),
    keyContext.key,
    keyContext.salt,
    keyContext.iterations,
  );
}

export async function encryptVaultText(
  plaintext: string,
  passphrase: string,
): Promise<EncryptedVaultEnvelope> {
  const salt = generateSalt();
  const key = await deriveVaultKey(passphrase, salt, PBKDF2_ITERATIONS);
  return encryptWithKey(plaintext, key, salt, PBKDF2_ITERATIONS);
}

export async function decryptVaultText(
  envelope: unknown,
  passphrase: string,
): Promise<string> {
  const parsed = parseEncryptedEnvelope(envelope);
  const key = await deriveVaultKey(passphrase, parsed.salt, parsed.iterations);
  return decryptParsedWithKey(parsed, key);
}

export async function encryptVaultJson<T>(
  value: T,
  passphrase: string,
): Promise<EncryptedVaultEnvelope> {
  return encryptVaultText(JSON.stringify(value), passphrase);
}

export async function decryptVaultJson<T>(
  envelope: unknown,
  passphrase: string,
): Promise<T> {
  return parseVaultJson<T>(await decryptVaultText(envelope, passphrase));
}
