import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const KEY_BYTES = 32;

export interface EncryptedSecret {
  version: 1;
  algorithm: "aes-256-gcm";
  keyId: string;
  iv: string;
  authTag: string;
  ciphertext: string;
}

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

export function decodeEncryptionKey(encoded = process.env.TOKEN_ENCRYPTION_KEY): Buffer {
  if (!encoded) throw new Error("TOKEN_ENCRYPTION_KEY is required");
  const key = decodeCanonicalBase64(encoded, "TOKEN_ENCRYPTION_KEY", KEY_BYTES);
  return key;
}

export function encryptSecret(
  plaintext: string,
  key: Buffer,
  keyId: string,
): EncryptedSecret {
  if (key.length !== KEY_BYTES) throw new Error("Encryption key must be exactly 32 bytes");
  if (!keyId.trim() || keyId.length > 128) throw new Error("Encryption key ID must be between 1 and 128 characters");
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

export function decryptSecret(payload: EncryptedSecret, key: Buffer): string {
  if (
    !payload ||
    payload.version !== 1 ||
    payload.algorithm !== ALGORITHM ||
    typeof payload.keyId !== "string" ||
    !payload.keyId.trim() ||
    payload.keyId.length > 128
  ) {
    throw new Error("Unsupported encrypted secret format");
  }
  if (key.length !== KEY_BYTES) throw new Error("Encryption key must be exactly 32 bytes");
  const iv = decodeCanonicalBase64(payload.iv, "Encrypted secret IV", 12);
  const authTag = decodeCanonicalBase64(payload.authTag, "Encrypted secret authentication tag", 16);
  const ciphertext = decodeCanonicalBase64(payload.ciphertext, "Encrypted secret ciphertext");
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return plaintext.toString("utf8");
}
