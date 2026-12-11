export const VAULT_ENVELOPE_VERSION = 1;
export const VAULT_KDF = 'PBKDF2-SHA256';
export const VAULT_CIPHER = 'AES-256-GCM';
export const PBKDF2_ITERATIONS = 600_000;
export const SALT_BYTES = 16;
export const IV_BYTES = 12;
export const GCM_TAG_BYTES = 16;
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

export class VaultWrongPassphraseError extends Error {
  readonly code = 'VAULT_WRONG_PASSPHRASE' as const;

  constructor(message = 'Incorrect vault passphrase.') {
    super(message);
    this.name = 'VaultWrongPassphraseError';
  }
}

export class VaultCorruptError extends Error {
  readonly code = 'VAULT_CORRUPT' as const;

  constructor(message = 'Vault payload is corrupt or malformed.') {
    super(message);
    this.name = 'VaultCorruptError';
  }
}

function getWebCrypto(): Crypto {
  const webCrypto = globalThis.crypto;
  if (!webCrypto?.subtle || !webCrypto.getRandomValues) {
    throw new Error('WebCrypto API is unavailable in this environment.');
  }
  return webCrypto;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function decodeBase64(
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

function buildEnvelopeAad(
  version: number,
  kdf: string,
  iterations: number,
  cipher: string,
): Uint8Array<ArrayBuffer> {
  const encoded = textEncoder.encode(
    `${version}|${kdf}|${iterations}|${cipher}`,
  );
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
}

function toArrayBufferBytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(input.byteLength));
  copy.set(input);
  return copy;
}

export function generateSalt(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(SALT_BYTES));
  getWebCrypto().getRandomValues(bytes);
  return bytes;
}

export function generateIv(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(IV_BYTES));
  getWebCrypto().getRandomValues(bytes);
  return bytes;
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
  const passphraseBytes = toArrayBufferBytes(textEncoder.encode(passphrase));
  const saltBytes = toArrayBufferBytes(salt);

  const keyMaterial = await subtle.importKey(
    'raw',
    passphraseBytes,
    { name: 'PBKDF2' },
    false,
    ['deriveKey'],
  );

  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: saltBytes,
      iterations,
    },
    keyMaterial,
    {
      name: 'AES-GCM',
      length: 256,
    },
    false,
    ['encrypt', 'decrypt'],
  );
}

export interface ParsedEncryptedEnvelope {
  version: typeof VAULT_ENVELOPE_VERSION;
  kdf: typeof VAULT_KDF;
  iterations: number;
  cipher: typeof VAULT_CIPHER;
  salt: Uint8Array<ArrayBuffer>;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: Uint8Array<ArrayBuffer>;
}

export function parseEncryptedEnvelope(raw: unknown): ParsedEncryptedEnvelope {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new VaultCorruptError('Vault envelope must be a non-null object.');
  }
  const record = raw as Record<string, unknown>;

  if (record.version !== VAULT_ENVELOPE_VERSION) {
    throw new VaultCorruptError('Unsupported vault envelope version.');
  }
  if (record.kdf !== VAULT_KDF) {
    throw new VaultCorruptError('Unsupported vault key derivation function.');
  }
  if (record.cipher !== VAULT_CIPHER) {
    throw new VaultCorruptError('Unsupported vault cipher algorithm.');
  }
  if (
    typeof record.iterations !== 'number' ||
    !Number.isInteger(record.iterations) ||
    record.iterations < PBKDF2_ITERATIONS ||
    record.iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new VaultCorruptError('Invalid vault KDF iteration count.');
  }

  const salt = decodeBase64(record.salt, 'salt');
  if (salt.byteLength !== SALT_BYTES) {
    throw new VaultCorruptError(
      `Invalid salt length: expected ${SALT_BYTES} bytes.`,
    );
  }

  const iv = decodeBase64(record.iv, 'iv');
  if (iv.byteLength !== IV_BYTES) {
    throw new VaultCorruptError(
      `Invalid IV length: expected ${IV_BYTES} bytes.`,
    );
  }

  const ciphertext = decodeBase64(record.ciphertext, 'ciphertext');
  if (ciphertext.byteLength < GCM_TAG_BYTES) {
    throw new VaultCorruptError('Encrypted vault ciphertext is truncated.');
  }

  return {
    version: VAULT_ENVELOPE_VERSION,
    kdf: VAULT_KDF,
    iterations: record.iterations,
    cipher: VAULT_CIPHER,
    salt,
    iv,
    ciphertext,
  };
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
  const iv = generateIv();
  const encodedPlaintext = toArrayBufferBytes(textEncoder.encode(plaintext));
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
    encodedPlaintext,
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
  const parsed = parseEncryptedEnvelope(envelope);
  return decryptParsedWithKey(parsed, key);
}

export async function decryptJsonWithKey<T>(
  envelope: unknown,
  key: CryptoKey,
): Promise<T> {
  const plaintext = await decryptWithKey(envelope, key);
  try {
    return JSON.parse(plaintext) as T;
  } catch {
    throw new VaultCorruptError('Decrypted vault payload is not valid JSON.');
  }
}

export async function encryptVaultText(
  plaintext: string,
  passphrase: string,
): Promise<EncryptedVaultEnvelope> {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('Passphrase must not be empty.');
  }
  const salt = generateSalt();
  const key = await deriveVaultKey(passphrase, salt, PBKDF2_ITERATIONS);
  return encryptWithKey(plaintext, key, salt, PBKDF2_ITERATIONS);
}

export async function decryptVaultText(
  envelope: unknown,
  passphrase: string,
): Promise<string> {
  const parsed = parseEncryptedEnvelope(envelope);
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new VaultWrongPassphraseError('Passphrase must not be empty.');
  }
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
  const plaintext = await decryptVaultText(envelope, passphrase);
  try {
    return JSON.parse(plaintext) as T;
  } catch {
    throw new VaultCorruptError('Decrypted vault payload is not valid JSON.');
  }
}
