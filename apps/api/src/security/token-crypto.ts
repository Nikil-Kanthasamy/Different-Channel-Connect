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

export function decodeEncryptionKey(encoded = process.env.TOKEN_ENCRYPTION_KEY): Buffer {
  if (!encoded) throw new Error("TOKEN_ENCRYPTION_KEY is required");
  const key = Buffer.from(encoded, "base64");
  if (key.length !== KEY_BYTES) {
    throw new Error("TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key");
  }
  return key;
}

export function encryptSecret(
  plaintext: string,
  key: Buffer,
  keyId: string,
): EncryptedSecret {
  if (key.length !== KEY_BYTES) throw new Error("Encryption key must be exactly 32 bytes");
  if (!keyId.trim()) throw new Error("Encryption key ID is required");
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
  if (payload.version !== 1 || payload.algorithm !== ALGORITHM) {
    throw new Error("Unsupported encrypted secret format");
  }
  if (key.length !== KEY_BYTES) throw new Error("Encryption key must be exactly 32 bytes");
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(payload.iv, "base64"));
  decipher.setAuthTag(Buffer.from(payload.authTag, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(payload.ciphertext, "base64")),
    decipher.final(),
  ]);
  return plaintext.toString("utf8");
}
