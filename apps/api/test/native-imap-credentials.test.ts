import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PrismaClient } from "@prisma/client";
import { decodeEncryptionKey, encryptSecret } from "../src/security/token-crypto.js";
import { resolveNativeImapSmtpCredentials } from "../src/email/token-resolver.js";

describe("native IMAP/SMTP encrypted credential resolver", () => {
  it("decrypts the stored mailbox credentials only for IMAP_SMTP accounts", async () => {
    const previousKey = process.env.TOKEN_ENCRYPTION_KEY;
    const previousKeyId = process.env.TOKEN_ENCRYPTION_KEY_ID;
    process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-v1";
    const credentials = {
      imap: { host: "imap.example.test", port: 993, secure: true, username: "user", password: "imap-secret" },
      smtp: { host: "smtp.example.test", port: 587, secure: false, username: "user", password: "smtp-secret" },
    };
    try {
      const encrypted = encryptSecret(JSON.stringify(credentials), decodeEncryptionKey(), "test-v1");
      const secretCipher = new Uint8Array(Buffer.from(JSON.stringify(encrypted), "utf8"));
      const prisma = {
        channelAccount: {
          findUnique: async () => ({
            id: "account-1",
            provider: "IMAP_SMTP",
            status: "CONNECTED",
            credential: { secretCipher },
          }),
        },
      } as unknown as PrismaClient;
      assert.deepEqual(await resolveNativeImapSmtpCredentials(prisma, "account-1"), credentials);
    } finally {
      if (previousKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
      else process.env.TOKEN_ENCRYPTION_KEY = previousKey;
      if (previousKeyId === undefined) delete process.env.TOKEN_ENCRYPTION_KEY_ID;
      else process.env.TOKEN_ENCRYPTION_KEY_ID = previousKeyId;
    }
  });

  it("rejects missing or non-native mailbox credentials", async () => {
    const prisma = {
      channelAccount: {
        findUnique: async () => ({ provider: "GMAIL", credential: { secretCipher: new Uint8Array() } }),
      },
    } as unknown as PrismaClient;
    await assert.rejects(resolveNativeImapSmtpCredentials(prisma, "account-1"), /credentials are missing/);
  });
});
