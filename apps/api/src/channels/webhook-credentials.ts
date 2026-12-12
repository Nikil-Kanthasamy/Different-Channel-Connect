import { decryptSecret, decodeEncryptionKeyring } from "../security/token-crypto.js";

/** Decrypt provider webhook credentials with the same retained-key lookup used by API requests. */
export function decryptWebhookCredential(cipher: Uint8Array): string {
  const payload = JSON.parse(Buffer.from(cipher).toString("utf8"));
  return decryptSecret(payload, decodeEncryptionKeyring());
}
