import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const KEY_BYTES = 32;
const DEFAULT_KEY_ID = "local-v1";

export interface EncryptedSecret {
  version: 1;
  algorithm: "aes-256-gcm";
  keyId: string;
  iv: string;
  authTag: string;
  ciphertext: string;
}

export type EncryptionKeyring = ReadonlyMap<string, Buffer>;

function decodeCanonicalBase64(value: string, label: string, expectedBytes?: number): Buffer {
  if (
    typeof value !== "string" ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  ) {
    throw new Error(`${label} must be valid padded base64`);
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value || (expectedBytes !== undefined && decoded.length !== expectedBytes)) {
    throw new Error(`${label} has an invalid encoded length`);
  }
  return decoded;
}

function validateKeyId(keyId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(keyId)) {
    throw new Error("Encryption key ID must be between 1 and 128 characters");
  }
}

export function decodeEncryptionKey(encoded = process.env.TOKEN_ENCRYPTION_KEY): Buffer {
  if (!encoded) throw new Error("TOKEN_ENCRYPTION_KEY is required");
  return decodeCanonicalBase64(encoded, "TOKEN_ENCRYPTION_KEY", KEY_BYTES);
}

/**
 * Reads the active key and retained decryption keys.
 * TOKEN_ENCRYPTION_KEYS is a JSON object mapping key IDs to canonical padded
 * base64 32-byte keys. TOKEN_ENCRYPTION_KEY_ID selects the key used for new
 * encryption. The legacy single-key variables remain supported.
 */
export function decodeEncryptionKeyring(env: NodeJS.ProcessEnv = process.env): Map<string, Buffer> {
  const configured = env.TOKEN_ENCRYPTION_KEYS;
  if (configured !== undefined) {
    if (!configured.trim()) throw new Error("TOKEN_ENCRYPTION_KEYS must not be empty");
    let parsed: unknown;
    try { parsed = JSON.parse(configured); } catch { throw new Error("TOKEN_ENCRYPTION_KEYS must be valid JSON"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("TOKEN_ENCRYPTION_KEYS must be a JSON object");
    }
    const entries = Object.entries(parsed as Record<string, unknown>);
    if (entries.length < 1 || entries.length > 20) {
      throw new Error("TOKEN_ENCRYPTION_KEYS must contain between 1 and 20 keys");
    }
    const keys = new Map<string, Buffer>();
    for (const [keyId, encoded] of entries) {
      validateKeyId(keyId);
      if (typeof encoded !== "string") throw new Error("Every TOKEN_ENCRYPTION_KEYS value must be a base64 string");
      keys.set(keyId, decodeCanonicalBase64(encoded, `TOKEN_ENCRYPTION_KEYS[${keyId}]`, KEY_BYTES));
    }
    const activeKeyId = env.TOKEN_ENCRYPTION_KEY_ID;
    if (!activeKeyId) throw new Error("TOKEN_ENCRYPTION_KEY_ID is required when TOKEN_ENCRYPTION_KEYS is configured");
    if (!keys.has(activeKeyId)) throw new Error("TOKEN_ENCRYPTION_KEY_ID must identify a configured encryption key");
    return keys;
  }

  const legacyKey = decodeEncryptionKey(env.TOKEN_ENCRYPTION_KEY);
  const keyId = env.TOKEN_ENCRYPTION_KEY_ID === undefined ? DEFAULT_KEY_ID : env.TOKEN_ENCRYPTION_KEY_ID;
  validateKeyId(keyId);
  return new Map([[keyId, legacyKey]]);
}

/** Returns false for missing or malformed credential-encryption configuration without exposing key material. */
export function isEncryptionKeyringConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    decodeEncryptionKeyring(env);
    return true;
  } catch {
    return false;
  }
}

export function decodeActiveEncryptionKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const keys = decodeEncryptionKeyring(env);
  const activeKeyId = env.TOKEN_ENCRYPTION_KEY_ID === undefined ? DEFAULT_KEY_ID : env.TOKEN_ENCRYPTION_KEY_ID;
  const active = keys.get(activeKeyId);
  if (!active) throw new Error("Active credential encryption key is not configured");
  return active;
}

export function encryptSecret(
  plaintext: string,
  key: Buffer,
  keyId: string,
): EncryptedSecret {
  if (key.length !== KEY_BYTES) throw new Error("Encryption key must be exactly 32 bytes");
  validateKeyId(keyId);
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return {
    version: 1,
    algorithm: ALGORITHM,
    keyId,
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

export function decryptSecret(payload: EncryptedSecret, key: Buffer | EncryptionKeyring): string {
  if (
    !payload ||
    payload.version !== 1 ||
    payload.algorithm !== ALGORITHM ||
    typeof payload.keyId !== "string"
  ) {
    throw new Error("Unsupported encrypted secret format");
  }
  validateKeyId(payload.keyId);
  const selectedKey = Buffer.isBuffer(key) ? key : key.get(payload.keyId);
  if (!selectedKey) throw new Error(`Encryption key ID "${payload.keyId}" is not available`);
  if (selectedKey.length !== KEY_BYTES) throw new Error("Encryption key must be exactly 32 bytes");
  const iv = decodeCanonicalBase64(payload.iv, "Encrypted secret IV", 12);
  const authTag = decodeCanonicalBase64(payload.authTag, "Encrypted secret authentication tag", 16);
  const ciphertext = decodeCanonicalBase64(payload.ciphertext, "Encrypted secret ciphertext");
  const decipher = createDecipheriv(ALGORITHM, selectedKey, iv);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return plaintext.toString("utf8");
}
