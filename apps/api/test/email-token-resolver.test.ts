import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { describe, it } from "node:test";
import { decryptSecret, encryptSecret } from "../src/security/token-crypto.js";
import { markEmailReconnectRequired, resolveEmailAccessToken } from "../src/email/token-resolver.js";

function cipher(value: string, key: Buffer): Uint8Array {
  return new Uint8Array(Buffer.from(JSON.stringify(encryptSecret(value, key, process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1")), "utf8"));
}

function open(value: Uint8Array, key: Buffer): string {
  return decryptSecret(JSON.parse(Buffer.from(value).toString("utf8")), key);
}

describe("email OAuth access-token refresh", () => {
  it("refreshes expired Gmail credentials and stores the rotated access token", async () => {
    const key = randomBytes(32);
    const previous = {
      encryptionKey: process.env.TOKEN_ENCRYPTION_KEY,
      googleClientId: process.env.GOOGLE_CLIENT_ID,
      googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
    };
    process.env.TOKEN_ENCRYPTION_KEY = key.toString("base64");
    process.env.GOOGLE_CLIENT_ID = "google-client";
    process.env.GOOGLE_CLIENT_SECRET = "google-secret";

    const account = {
      id: "mailbox-1",
      tenantId: "tenant-1",
      agentId: "agent-1",
      provider: "GMAIL",
      status: "CONNECTED",
      credential: {
        accessTokenCipher: cipher("expired-access-token", key),
        refreshTokenCipher: cipher("refresh-token-original", key),
        expiresAt: new Date(Date.now() - 60_000),
      },
    };
    let saved: { data: Record<string, unknown> } | undefined;
    const prisma = {
      channelAccount: { findUnique: async () => account },
      encryptedCredential: {
        findUnique: async () => account.credential,
        updateMany: async (args: { data: Record<string, unknown> }) => {
          saved = args;
          return { count: 1 };
        },
      },
    } as unknown as PrismaClient;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), "https://oauth2.googleapis.com/token");
      assert.equal(init?.method, "POST");
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal, "OAuth token refresh must have a bounded timeout");
      const body = new URLSearchParams(String(init?.body ?? ""));
      assert.equal(body.get("grant_type"), "refresh_token");
      assert.equal(body.get("refresh_token"), "refresh-token-original");
      return new Response(JSON.stringify({
        access_token: "fresh-access-token",
        expires_in: 3600,
      }), { status: 200 });
    };
    try {
      const token = await resolveEmailAccessToken(prisma, "mailbox-1");
      assert.equal(token, "fresh-access-token");
      assert.ok(saved);
      assert.equal(saved.data.refreshTokenCipher, undefined);
      assert.equal(open(saved.data.accessTokenCipher as Uint8Array, key), "fresh-access-token");
      assert.equal(saved.data.expiresAt instanceof Date, true);
    } finally {
      globalThis.fetch = originalFetch;
      if (previous.encryptionKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
      else process.env.TOKEN_ENCRYPTION_KEY = previous.encryptionKey;
      if (previous.googleClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
      else process.env.GOOGLE_CLIENT_ID = previous.googleClientId;
      if (previous.googleClientSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
      else process.env.GOOGLE_CLIENT_SECRET = previous.googleClientSecret;
    }
  });

  it("rejects a successful OAuth response without a valid expiry lifetime", async () => {
    const key = randomBytes(32);
    const previous = {
      encryptionKey: process.env.TOKEN_ENCRYPTION_KEY,
      googleClientId: process.env.GOOGLE_CLIENT_ID,
      googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
    };
    process.env.TOKEN_ENCRYPTION_KEY = key.toString("base64");
    process.env.GOOGLE_CLIENT_ID = "google-client";
    process.env.GOOGLE_CLIENT_SECRET = "google-secret";
    const account = {
      id: "mailbox-no-expiry",
      tenantId: "tenant-1",
      agentId: "agent-1",
      provider: "GMAIL",
      status: "CONNECTED",
      credential: {
        accessTokenCipher: cipher("expired-access-token", key),
        refreshTokenCipher: cipher("refresh-token", key),
        expiresAt: new Date(Date.now() - 60_000),
      },
    };
    const prisma = {
      channelAccount: { findUnique: async () => account },
    } as unknown as PrismaClient;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({ access_token: "token-without-expiry" }), { status: 200 });
    try {
      await assert.rejects(
        resolveEmailAccessToken(prisma, "mailbox-no-expiry"),
        /valid expiry lifetime/,
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (previous.encryptionKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
      else process.env.TOKEN_ENCRYPTION_KEY = previous.encryptionKey;
      if (previous.googleClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
      else process.env.GOOGLE_CLIENT_ID = previous.googleClientId;
      if (previous.googleClientSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
      else process.env.GOOGLE_CLIENT_SECRET = previous.googleClientSecret;
    }
  });

  it("returns a concurrently refreshed credential instead of overwriting it", async () => {
    const key = randomBytes(32);
    const previous = {
      encryptionKey: process.env.TOKEN_ENCRYPTION_KEY,
      googleClientId: process.env.GOOGLE_CLIENT_ID,
      googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
    };
    process.env.TOKEN_ENCRYPTION_KEY = key.toString("base64");
    process.env.GOOGLE_CLIENT_ID = "google-client";
    process.env.GOOGLE_CLIENT_SECRET = "google-secret";
    const account = {
      id: "mailbox-race",
      tenantId: "tenant-1",
      agentId: "agent-1",
      provider: "GMAIL",
      status: "CONNECTED",
      credential: {
        accessTokenCipher: cipher("old-access-token", key),
        refreshTokenCipher: cipher("old-refresh-token", key),
        expiresAt: new Date(Date.now() - 60_000),
      },
    };
    const latest = {
      accessTokenCipher: cipher("newer-access-token", key),
      refreshTokenCipher: cipher("newer-refresh-token", key),
      expiresAt: new Date(Date.now() + 60 * 60_000),
    };
    const prisma = {
      channelAccount: { findUnique: async () => account },
      encryptedCredential: {
        findUnique: async () => latest,
        updateMany: async () => ({ count: 0 }),
      },
    } as unknown as PrismaClient;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({
      access_token: "stale-response-token",
      refresh_token: "stale-response-refresh",
      expires_in: 3600,
    }), { status: 200 });
    try {
      const token = await resolveEmailAccessToken(prisma, "mailbox-race");
      assert.equal(token, "newer-access-token");
      assert.equal(open(latest.accessTokenCipher, key), "newer-access-token");
    } finally {
      globalThis.fetch = originalFetch;
      if (previous.encryptionKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
      else process.env.TOKEN_ENCRYPTION_KEY = previous.encryptionKey;
      if (previous.googleClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
      else process.env.GOOGLE_CLIENT_ID = previous.googleClientId;
      if (previous.googleClientSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
      else process.env.GOOGLE_CLIENT_SECRET = previous.googleClientSecret;
    }
  });

  it("serializes reconnect-required status with disconnect and only updates a still-connected mailbox", async () => {
    const calls: unknown[] = [];
    let status = "CONNECTED";
    const prisma = {
      $transaction: async (work: (tx: unknown) => Promise<boolean>) => work({
        $queryRawUnsafe: async (_query: string, key: string) => { calls.push(["lock", key]); },
        channelAccount: {
          updateMany: async (args: { where: { status: string }; data: { status: string } }) => {
            calls.push(["updateMany", args]);
            if (status !== args.where.status) return { count: 0 };
            status = args.data.status;
            return { count: 1 };
          },
        },
      }),
    } as unknown as PrismaClient;
    const account = { id: "mailbox-1", tenantId: "tenant-1", agentId: "agent-1", provider: "GMAIL" as const };
    assert.equal(await markEmailReconnectRequired(prisma, account), true);
    assert.deepEqual(calls[0], ["lock", "tenant-1:agent-1:gmail"]);
    assert.equal(status, "RECONNECT_REQUIRED");
    status = "DISCONNECTED";
    assert.equal(await markEmailReconnectRequired(prisma, account), false);
    assert.equal(status, "DISCONNECTED");
  });
});


describe("native IMAP/SMTP credential resolution", () => {
  it("refuses credentials for a mailbox that is no longer connected", async () => {
    let credentialReads = 0;
    const prisma = {
      channelAccount: {
        findUnique: async () => ({
          id: "native-mailbox-1",
          provider: "IMAP_SMTP",
          status: "DISCONNECTED",
          credential: { secretCipher: new Uint8Array([1, 2, 3]) },
        }),
      },
      encryptedCredential: {
        findUnique: async () => { credentialReads += 1; return null; },
      },
    } as unknown as PrismaClient;

    const { resolveNativeImapSmtpCredentials } = await import("../src/email/token-resolver.js");
    await assert.rejects(
      resolveNativeImapSmtpCredentials(prisma, "native-mailbox-1"),
      /Native IMAP\/SMTP credentials are missing/,
    );
    assert.equal(credentialReads, 0);
  });
});
