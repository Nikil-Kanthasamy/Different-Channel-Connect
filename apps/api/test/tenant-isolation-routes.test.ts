import assert from "node:assert/strict";
import { once } from "node:events";
import express, { type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { describe, it } from "node:test";
import { createEmailInboxRouter } from "../src/email/inbox-routes.js";
import { createNativeImapRouter } from "../src/email/native-imap-routes.js";
import { createMessagingRouter } from "../src/channels/messaging-routes.js";
import { createSenderRuleRouter } from "../src/channels/sender-rule-routes.js";
import { createEmailOAuthRouter } from "../src/email/oauth-routes.js";
import { createUnipileRouter } from "../src/channels/unipile-routes.js";
import { createLinkedInRouter } from "../src/channels/linkedin-routes.js";
import { createInstagramRouter } from "../src/channels/instagram-routes.js";
import { createTelegramRouter } from "../src/channels/telegram-routes.js";
import { createWhatsAppUploadRouter } from "../src/channels/whatsapp-upload-routes.js";
import { createWhatsAppRouter } from "../src/channels/whatsapp-routes.js";
import { createWhatsAppUploadRouter } from "../src/channels/whatsapp-upload-routes.js";

const authContext = {
  userId: "user-owned",
  tenantId: "tenant-owned",
  sessionId: "session-owned",
  email: "owner@example.test",
};

async function exerciseScopedRoute(
  routerFactory: (prisma: PrismaClient, auth: RequestHandler) => express.Router,
  path: string,
  method = "GET",
  body?: string,
  contentType = "application/json",
) {
  let capturedWhere: Record<string, unknown> | undefined;
  const prisma = {
    channelAccount: {
      findFirst: async (args: { where: Record<string, unknown> }) => {
        capturedWhere = args.where;
        // Simulate that the requested account belongs to a different tenant.
        return null;
      },
    },
  } as unknown as PrismaClient;

  const app = express();
  const auth: RequestHandler = (request, _response, next) => {
    Object.assign(request, { auth: authContext });
    next();
  };
  app.use(express.json());
  app.use(routerFactory(prisma, auth));
  const server = app.listen(0);
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const response = await fetch("http://127.0.0.1:" + address.port + path, {
      method,
      headers: body ? { "Content-Type": contentType } : undefined,
      body,
    });
    assert.equal(response.status, 404);
    assert.equal(capturedWhere?.id, "account-from-another-tenant");
    assert.equal(capturedWhere?.agentId, "agent-from-another-tenant");
    assert.equal(capturedWhere?.tenantId, authContext.tenantId);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

describe("cross-account email inbox isolation", () => {
  it("limits the aggregated mailbox query to connected email accounts in the authenticated tenant and agent", async () => {
    let capturedWhere: Record<string, unknown> | undefined;
    const prisma = {
      channelAccount: {
        findMany: async (args: { where: Record<string, unknown> }) => {
          capturedWhere = args.where;
          return [];
        },
      },
      conversation: { findMany: async () => [] },
    } as unknown as PrismaClient;
    const app = express();
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    app.use(createEmailInboxRouter(prisma, auth));
    const server = app.listen(0);
    await once(server, "listening");
    try {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const response = await fetch("http://127.0.0.1:" + address.port + "/agents/agent-owned/inbox/threads");
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { items: [] });
      assert.equal(capturedWhere?.tenantId, authContext.tenantId);
      assert.equal(capturedWhere?.agentId, "agent-owned");
      assert.equal(capturedWhere?.status, "CONNECTED");
      assert.deepEqual(capturedWhere?.provider, { in: ["GMAIL", "OUTLOOK", "IMAP_SMTP"] });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("paginates across accounts with a stable timestamp-and-id cursor", async () => {
    const accounts = [
      { id: "mailbox-a", provider: "GMAIL", emailAddress: "a@example.test", displayName: "A" },
      { id: "mailbox-b", provider: "OUTLOOK", emailAddress: "b@example.test", displayName: "B" },
    ];
    const timestamp = new Date("2026-01-02T03:04:05.000Z");
    const rows = [
      { id: "thread-c", channelAccountId: "mailbox-b", externalThreadId: "ext-c", subject: "C", participantSummary: [], lastMessageAt: timestamp, unreadCount: 0 },
      { id: "thread-b", channelAccountId: "mailbox-a", externalThreadId: "ext-b", subject: "B", participantSummary: [], lastMessageAt: timestamp, unreadCount: 1 },
      { id: "thread-a", channelAccountId: "mailbox-a", externalThreadId: "ext-a", subject: "A", participantSummary: [], lastMessageAt: null, unreadCount: 2 },
    ];
    const conversationQueries: Array<Record<string, unknown>> = [];
    const prisma = {
      channelAccount: { findMany: async () => accounts },
      conversation: {
        findMany: async (args: Record<string, unknown>) => {
          conversationQueries.push(args);
          const take = Number(args.take);
          const cursorWhere = args.where as Record<string, unknown>;
          const hasCursor = "OR" in cursorWhere;
          return (hasCursor ? rows.slice(2) : rows).slice(0, take);
        },
      },
    } as unknown as PrismaClient;
    const app = express();
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    app.use(createEmailInboxRouter(prisma, auth));
    const server = app.listen(0);
    await once(server, "listening");
    try {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const base = "http://127.0.0.1:" + address.port + "/agents/agent-owned/inbox/threads";
      const first = await fetch(base + "?limit=2");
      assert.equal(first.status, 200);
      const firstPage = await first.json() as { items: Array<{ accountId: string; accountAddress: string }>; nextCursor?: string };
      assert.deepEqual(firstPage.items.map((item) => item.accountId), ["mailbox-b", "mailbox-a"]);
      assert.equal(firstPage.items[0]?.accountAddress, "b@example.test");
      assert.ok(firstPage.nextCursor);
      const decoded = JSON.parse(Buffer.from(firstPage.nextCursor!, "base64url").toString("utf8")) as { id: string; lastMessageAt: string | null };
      assert.deepEqual(decoded, { id: "thread-b", lastMessageAt: timestamp.toISOString() });

      const second = await fetch(base + "?limit=2&cursor=" + encodeURIComponent(firstPage.nextCursor!));
      assert.equal(second.status, 200);
      const secondPage = await second.json() as { items: Array<{ externalThreadId: string }>; nextCursor?: string };
      assert.deepEqual(secondPage.items.map((item) => item.externalThreadId), ["ext-a"]);
      assert.equal(secondPage.nextCursor, undefined);
      assert.deepEqual((conversationQueries[0]?.where as Record<string, unknown>).channelAccountId, { in: ["mailbox-a", "mailbox-b"] });
      const continuation = conversationQueries[1]?.where as Record<string, unknown>;
      assert.ok(Array.isArray(continuation.OR));
      assert.equal(conversationQueries[0]?.take, 3);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("rejects malformed opaque pagination cursors", async () => {
    const prisma = { channelAccount: { findMany: async () => { throw new Error("should not query"); } } } as unknown as PrismaClient;
    const app = express();
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    app.use(createEmailInboxRouter(prisma, auth));
    const server = app.listen(0);
    await once(server, "listening");
    try {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      for (const cursor of ["not-a-cursor", "a".repeat(1025)]) {
        const response = await fetch("http://127.0.0.1:" + address.port + "/agents/agent-owned/inbox/threads?cursor=" + encodeURIComponent(cursor));
        assert.equal(response.status, 400);
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

describe("tenant isolation on connected-account routes", () => {
  it("scopes email inbox account lookups to the authenticated tenant and requested agent", async () => {
    await exerciseScopedRoute(
      createEmailInboxRouter,
      "/agents/agent-from-another-tenant/email/accounts/account-from-another-tenant/folders",
    );
  });

  it("scopes messaging account lookups to the authenticated tenant and requested agent", async () => {
    await exerciseScopedRoute(
      createMessagingRouter,
      "/agents/agent-from-another-tenant/channels/account-from-another-tenant/conversations",
    );
  });

  it("scopes message history reads to the authenticated tenant and requested agent", async () => {
    await exerciseScopedRoute(
      createMessagingRouter,
      "/agents/agent-from-another-tenant/channels/account-from-another-tenant/conversations/conversation-1/messages",
    );
  });

  it("scopes outbound message sends to the authenticated tenant and requested agent", async () => {
    await exerciseScopedRoute(
      createMessagingRouter,
      "/agents/agent-from-another-tenant/channels/account-from-another-tenant/conversations/conversation-1/messages",
      "POST",
      JSON.stringify({ text: "tenant isolation check", idempotencyKey: "tenant-test-key-123" }),
    );
  });

  it("scopes sender-rule account lookups to the authenticated tenant and requested agent", async () => {
    await exerciseScopedRoute(
      createSenderRuleRouter,
      "/agents/agent-from-another-tenant/accounts/account-from-another-tenant/sender-rules",
    );
  });

  it("scopes WhatsApp media uploads to the authenticated tenant and requested agent", async () => {
    await exerciseScopedRoute(
      createWhatsAppUploadRouter,
      "/agents/agent-from-another-tenant/channels/account-from-another-tenant/media",
      "POST",
      "test-media-bytes",
      "application/octet-stream",
    );
  });

  it("scopes Instagram token refresh account lookups to the authenticated tenant and requested agent", async () => {
    await exerciseScopedRoute(
      createInstagramRouter,
      "/agents/agent-from-another-tenant/providers/instagram/account-from-another-tenant/refresh",
      "POST",
    );
  });

  it("scopes LinkedIn member publishing account lookups to the authenticated tenant and requested agent", async () => {
    await exerciseScopedRoute(
      createLinkedInRouter,
      "/agents/agent-from-another-tenant/channels/account-from-another-tenant/linkedin/posts",
      "POST",
      JSON.stringify({ text: "tenant isolation check" }),
    );
  });

  it("scopes LinkedIn organization image uploads to the authenticated tenant and requested agent", async () => {
    await exerciseScopedRoute(
      createLinkedInRouter,
      "/agents/agent-from-another-tenant/channels/account-from-another-tenant/linkedin/organizations/123/media",
      "POST",
      JSON.stringify({ imageBase64: "iVBORw0KGgo=", mimeType: "image/png" }),
    );
  });

  it("scopes LinkedIn organization posts to the authenticated tenant and requested agent", async () => {
    await exerciseScopedRoute(
      createLinkedInRouter,
      "/agents/agent-from-another-tenant/channels/account-from-another-tenant/linkedin/organizations/123/posts",
      "POST",
      JSON.stringify({ text: "tenant isolation check" }),
    );
  });

  it("scopes Instagram message reactions to the authenticated tenant and requested agent", async () => {
    await exerciseScopedRoute(
      createInstagramRouter,
      "/agents/agent-from-another-tenant/providers/instagram/account-from-another-tenant/conversations/conversation-1/messages/message-1/reaction",
      "POST",
      JSON.stringify({ action: "unreact" }),
    );
  });

  it("scopes WhatsApp media uploads to the authenticated tenant and requested agent", async () => {
    await exerciseScopedRoute(
      createWhatsAppUploadRouter,
      "/agents/agent-from-another-tenant/channels/account-from-another-tenant/media",
      "POST",
      "test-image-bytes",
      "application/octet-stream",
    );
  });
});


async function exerciseAgentScopedConnectRoute(
  routerFactory: (prisma: PrismaClient, auth: RequestHandler) => express.Router,
  path: string,
  body?: string,
) {
  let capturedWhere: Record<string, unknown> | undefined;
  const prisma = {
    agent: {
      findFirst: async (args: { where: Record<string, unknown> }) => {
        capturedWhere = args.where;
        return null;
      },
    },
  } as unknown as PrismaClient;
  const app = express();
  app.use(express.json());
  const auth: RequestHandler = (request, _response, next) => {
    Object.assign(request, { auth: authContext });
    next();
  };
  app.use(routerFactory(prisma, auth));
  const server = app.listen(0);
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const response = await fetch("http://127.0.0.1:" + address.port + path, {
      method: "POST",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body,
    });
    assert.equal(response.status, 404);
    assert.equal(capturedWhere?.id, "agent-from-another-tenant");
    assert.equal(capturedWhere?.tenantId, authContext.tenantId);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

describe("tenant isolation on provider connection routes", () => {
  it("prevents OAuth connection attempts for agents outside the authenticated tenant", async () => {
    await exerciseAgentScopedConnectRoute(
      createEmailOAuthRouter,
      "/agents/agent-from-another-tenant/providers/gmail/connect",
    );
  });

  it("prevents native IMAP/SMTP connection attempts for agents outside the authenticated tenant", async () => {
    await exerciseAgentScopedConnectRoute(
      createNativeImapRouter,
      "/agents/agent-from-another-tenant/providers/imap_smtp/connect-native",
      JSON.stringify({
        emailAddress: "mailbox@example.test",
        imap: { host: "imap.example.test", port: 993, secure: true, username: "mailbox", password: "test-password" },
        smtp: { host: "smtp.example.test", port: 465, secure: true, username: "mailbox", password: "test-password" },
      }),
    );
  });

  it("prevents Unipile connection attempts for agents outside the authenticated tenant", async () => {
    await exerciseAgentScopedConnectRoute(
      createUnipileRouter,
      "/agents/agent-from-another-tenant/providers/whatsapp/connect",
    );
  });

  it("prevents LinkedIn OAuth connection attempts for agents outside the authenticated tenant", async () => {
    await exerciseAgentScopedConnectRoute(
      createLinkedInRouter,
      "/agents/agent-from-another-tenant/providers/linkedin/connect",
    );
  });

  it("prevents LinkedIn token connection attempts for agents outside the authenticated tenant", async () => {
    await exerciseAgentScopedConnectRoute(
      createLinkedInRouter,
      "/agents/agent-from-another-tenant/providers/linkedin/connect-token",
      JSON.stringify({ accessToken: "linkedin-test-access-token-123456" }),
    );
  });

  it("prevents Telegram bot connection attempts for agents outside the authenticated tenant", async () => {
    await exerciseAgentScopedConnectRoute(
      createTelegramRouter,
      "/agents/agent-from-another-tenant/providers/telegram/connect",
      JSON.stringify({ botToken: "12345678901234567890:abcdefghijklmnopqrstuvwxyz" }),
    );
  });

  it("prevents WhatsApp Cloud API connection attempts for agents outside the authenticated tenant", async () => {
    await exerciseAgentScopedConnectRoute(
      createWhatsAppRouter,
      "/agents/agent-from-another-tenant/providers/whatsapp/connect",
      JSON.stringify({ phoneNumberId: "123456789012345", businessAccountId: "987654321098765", accessToken: "whatsapp-test-access-token-123456" }),
    );
  });

  it("prevents Instagram token connection attempts for agents outside the authenticated tenant", async () => {
    await exerciseAgentScopedConnectRoute(
      createInstagramRouter,
      "/agents/agent-from-another-tenant/providers/instagram/connect",
      JSON.stringify({ accessToken: "instagram-test-access-token-123456" }),
    );
  });
});
