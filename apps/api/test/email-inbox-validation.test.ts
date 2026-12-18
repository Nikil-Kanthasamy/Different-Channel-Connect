import assert from "node:assert/strict";
import { once } from "node:events";
import express, { type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { describe, it } from "node:test";
import { createEmailInboxRouter, emailAttachmentErrorResponse, emailProviderErrorResponse, isDefinitiveEmailSendRejection } from "../src/email/inbox-routes.js";
import { ProviderRateLimitError } from "../src/email/http-response.js";

async function postSend(body: unknown) {
  const prisma = {
    channelAccount: {
      findFirst: async () => ({
        id: "account-1",
        tenantId: "tenant-1",
        agentId: "agent-1",
        provider: "GMAIL",
        externalAccountId: "mailbox@example.test",
        displayName: "Mailbox",
        emailAddress: "mailbox@example.test",
      }),
    },
  } as unknown as PrismaClient;
  const auth: RequestHandler = (request, _response, next) => {
    Object.assign(request, {
      auth: {
        userId: "user-1",
        tenantId: "tenant-1",
        sessionId: "session-1",
        email: "owner@example.test",
      },
    });
    next();
  };
  const app = express();
  app.use(express.json({ limit: "16mb" }));
  app.use(createEmailInboxRouter(prisma, auth));
  const server = app.listen(0);
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return await fetch("http://127.0.0.1:" + address.port + "/agents/agent-1/email/accounts/account-1/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function postSendWithPriorDelivery(prior: { id: string; status: string; retryAfterAt: Date | null; externalMessageId?: string | null }) {
  let claimCalls = 0;
  const prisma = {
    channelAccount: {
      findFirst: async () => ({
        id: "account-1",
        tenantId: "tenant-1",
        agentId: "agent-1",
        provider: "GMAIL",
        externalAccountId: "mailbox@example.test",
        displayName: "Mailbox",
        emailAddress: "mailbox@example.test",
      }),
    },
    outboundDelivery: {
      findUnique: async () => prior,
      updateMany: async () => { claimCalls += 1; return { count: 1 }; },
    },
  } as unknown as PrismaClient;
  const auth: RequestHandler = (request, _response, next) => {
    Object.assign(request, {
      auth: {
        userId: "user-1",
        tenantId: "tenant-1",
        sessionId: "session-1",
        email: "owner@example.test",
      },
    });
    next();
  };
  const app = express();
  app.use(express.json({ limit: "16mb" }));
  app.use(createEmailInboxRouter(prisma, auth));
  const server = app.listen(0);
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const response = await fetch("http://127.0.0.1:" + address.port + "/agents/agent-1/email/accounts/account-1/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(baseMessage),
    });
    return { response, claimCalls };
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function getDeliveryStatus() {
  const prisma = {
    channelAccount: {
      findFirst: async (args: { where: { tenantId: string; agentId: string; id: string } }) => {
        assert.deepEqual(args.where, {
          tenantId: "tenant-1",
          agentId: "agent-1",
          id: "account-1",
          provider: { in: ["GMAIL", "OUTLOOK", "IMAP_SMTP"] },
        });
        return { id: "account-1" };
      },
    },
    outboundDelivery: {
      findUnique: async (args: { where: { channelAccountId_idempotencyKey: { channelAccountId: string; idempotencyKey: string } } }) => {
        assert.deepEqual(args.where.channelAccountId_idempotencyKey, {
          channelAccountId: "account-1",
          idempotencyKey: "delivery-key-1",
        });
        return {
          status: "PROCESSING",
          externalMessageId: null,
          errorCode: null,
          createdAt: new Date("2026-12-13T00:00:00.000Z"),
          updatedAt: new Date("2026-12-13T00:01:00.000Z"),
        };
      },
    },
  } as unknown as PrismaClient;
  const auth: RequestHandler = (request, _response, next) => {
    Object.assign(request, {
      auth: {
        userId: "user-1",
        tenantId: "tenant-1",
        sessionId: "session-1",
        email: "owner@example.test",
      },
    });
    next();
  };
  const app = express();
  app.use(createEmailInboxRouter(prisma, auth));
  const server = app.listen(0);
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return await fetch(
      "http://127.0.0.1:" + address.port +
      "/agents/agent-1/email/accounts/account-1/deliveries?idempotencyKey=delivery-key-1",
    );
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function getAttachmentWithoutMailbox() {
  const prisma = {
    channelAccount: { findFirst: async () => null },
  } as unknown as PrismaClient;
  const auth: RequestHandler = (request, _response, next) => {
    Object.assign(request, {
      auth: {
        userId: "user-1",
        tenantId: "tenant-1",
        sessionId: "session-1",
        email: "owner@example.test",
      },
    });
    next();
  };
  const app = express();
  app.use(createEmailInboxRouter(prisma, auth));
  const server = app.listen(0);
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return await fetch(
      "http://127.0.0.1:" + address.port +
      "/agents/agent-1/email/accounts/account-1/messages/message-1/attachments/attachment-1",
    );
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

const baseMessage = {
  to: [{ address: "recipient@example.test" }],
  subject: "Attachment validation",
  textBody: "See attached",
  idempotencyKey: "attachment-test-1",
};

describe("email provider error handling", () => {
  it("uses generic operation-specific messages instead of reflecting provider details", () => {
    assert.deepEqual(emailProviderErrorResponse("folders"), {
      status: 502, error: "Could not list email folders",
    });
    assert.deepEqual(emailProviderErrorResponse("conversations"), {
      status: 502, error: "Could not load email conversations",
    });
    assert.deepEqual(emailProviderErrorResponse("messages"), {
      status: 502, error: "Could not read email messages",
    });
    assert.deepEqual(emailProviderErrorResponse("send"), {
      status: 502, error: "Email delivery failed",
    });
    assert.deepEqual(emailProviderErrorResponse("mark-read"), {
      status: 502, error: "Could not update email read state",
    });
    assert.deepEqual(emailProviderErrorResponse("archive"), {
      status: 502, error: "Could not archive email conversations",
    });
  });
});

describe("email send failure certainty", () => {
  it("marks explicit provider rejections as safely retryable failures", () => {
    assert.equal(isDefinitiveEmailSendRejection(new Error("Gmail API 400: invalid request")), true);
    assert.equal(isDefinitiveEmailSendRejection(new Error("Microsoft Graph 429: throttled")), true);
    assert.equal(isDefinitiveEmailSendRejection(Object.assign(new Error("SMTP rejected"), { responseCode: 550 })), true);
    assert.equal(isDefinitiveEmailSendRejection(Object.assign(new Error("SMTP authentication failed"), { code: "EAUTH" })), true);
  });

  it("treats typed quota denials from every email transport as definite pre-acceptance failures", () => {
    for (const provider of ["Gmail API", "Microsoft Graph", "Unipile", "SMTP"]) {
      assert.equal(
        isDefinitiveEmailSendRejection(new ProviderRateLimitError(provider, "30", "Configured quota exceeded")),
        true,
        provider,
      );
    }
  });

  it("keeps idempotency reserved when provider acceptance is uncertain", () => {
    assert.equal(isDefinitiveEmailSendRejection(new Error("Gmail API 408: request timeout")), false);
    assert.equal(isDefinitiveEmailSendRejection(new Error("Microsoft Graph 500: server error")), false);
    assert.equal(isDefinitiveEmailSendRejection(Object.assign(new Error("socket reset"), { code: "ECONNRESET" })), false);
    assert.equal(isDefinitiveEmailSendRejection(new Error("request timed out")), false);
  });
});

describe("email send retry-after enforcement", () => {
  it("blocks reuse of an idempotency key until its persisted provider retry deadline", async () => {
    const retryAfterAt = new Date(Date.now() + 60_000);
    const { response, claimCalls } = await postSendWithPriorDelivery({
      id: "delivery-1",
      status: "FAILED",
      retryAfterAt,
      externalMessageId: null,
    });
    assert.equal(response.status, 429);
    assert.ok(Number(response.headers.get("Retry-After")) >= 1);
    const body = await response.json() as { retryAfterMs?: number };
    assert.ok(typeof body.retryAfterMs === "number" && body.retryAfterMs > 0);
    assert.equal(claimCalls, 0);
  });
});

describe("tenant-scoped email delivery status", () => {
  it("returns status metadata for an idempotency key without exposing delivery content", async () => {
    const response = await getDeliveryStatus();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await response.json(), {
      status: "PROCESSING",
      createdAt: "2026-12-13T00:00:00.000Z",
      updatedAt: "2026-12-13T00:01:00.000Z",
    });
  });
});

describe("private email attachment response headers", () => {
  it("marks attachment routes as private, non-cacheable, and nosniff", async () => {
    const response = await getAttachmentWithoutMailbox();
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("pragma"), "no-cache");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  });
});

describe("email attachment download error handling", () => {
  it("maps provider size-limit errors to 413 without exposing provider details", () => {
    assert.deepEqual(
      emailAttachmentErrorResponse(new Error("Gmail attachment exceeds the 10 MiB retrieval limit")),
      { status: 413, error: "Email attachment exceeds the 10 MiB retrieval limit" },
    );
  });

  it("hides provider response bodies and internal errors from clients", () => {
    assert.deepEqual(
      emailAttachmentErrorResponse(new Error("Microsoft Graph 403: account token secret")),
      { status: 502, error: "Could not download email attachment" },
    );
    assert.deepEqual(
      emailAttachmentErrorResponse(new Error("Unipile API 500: internal provider trace")),
      { status: 502, error: "Could not download email attachment" },
    );
    assert.deepEqual(
      emailAttachmentErrorResponse(new Error("database connection details")),
      { status: 502, error: "Could not download email attachment" },
    );
    assert.deepEqual(
      emailAttachmentErrorResponse("unknown failure"),
      { status: 502, error: "Could not download email attachment" },
    );
  });
});

describe("email send attachment validation", () => {
  it("rejects filenames containing header control characters", async () => {
    const response = await postSend({
      ...baseMessage,
      attachments: [{
        fileName: "invoice\r\nBcc: attacker@example.test.pdf",
        mimeType: "application/pdf",
        contentBase64: Buffer.from("file").toString("base64"),
      }],
    });
    assert.equal(response.status, 400);
  });

  it("rejects malformed attachment base64", async () => {
    const response = await postSend({
      ...baseMessage,
      attachments: [{
        fileName: "invoice.pdf",
        mimeType: "application/pdf",
        contentBase64: "not base64!",
      }],
    });
    assert.equal(response.status, 400);
  });

  it("rejects noncanonical base64 padding bits", async () => {
    const response = await postSend({
      ...baseMessage,
      attachments: [{
        fileName: "invoice.pdf",
        mimeType: "application/pdf",
        // Decodes to the same byte as AA==, but has non-zero unused pad bits.
        contentBase64: "AB==",
      }],
    });
    assert.equal(response.status, 400);
  });

  it("rejects attachment payloads exceeding the per-file size limit", async () => {
    const response = await postSend({
      ...baseMessage,
      attachments: [{
        fileName: "large.pdf",
        mimeType: "application/pdf",
        contentBase64: "A".repeat(4_194_305),
      }],
    });
    assert.equal(response.status, 400);
  });

  it("rejects aggregate attachments exceeding the combined size limit", async () => {
    const contentBase64 = Buffer.alloc(2_400_000).toString("base64");
    const response = await postSend({
      ...baseMessage,
      attachments: Array.from({ length: 4 }, (_, index) => ({
        fileName: `part-${index}.pdf`,
        mimeType: "application/pdf",
        contentBase64,
      })),
    });
    assert.equal(response.status, 400);
  });
});


describe("email compose request size boundary", () => {
  it("rejects JSON above the scoped 16 MiB parser limit before mailbox lookup", async () => {
    let accountLookups = 0;
    const prisma = {
      channelAccount: {
        findFirst: async () => { accountLookups += 1; return null; },
      },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, {
        auth: { userId: "user-1", tenantId: "tenant-1", sessionId: "session-1", email: "owner@example.test" },
      });
      next();
    };
    const app = express();
    app.use("/api/v1/agents/:agentId/email/accounts/:accountId", express.json({ limit: "16mb" }));
    app.use("/api/v1", createEmailInboxRouter(prisma, auth));
    app.use((error: unknown, _request: express.Request, response: express.Response, next: express.NextFunction) => {
      if (response.headersSent) { next(error); return; }
      const status = typeof error === "object" && error !== null && "status" in error &&
        typeof error.status === "number" ? error.status : 500;
      response.status(status === 413 ? 413 : 500).json({
        error: status === 413 ? "Request body is too large" : "Internal server error",
      });
    });
    const server = app.listen(0);
    await once(server, "listening");
    try {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const response = await fetch(
        "http://127.0.0.1:" + address.port + "/api/v1/agents/agent-1/email/accounts/account-1/send",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ textBody: "x".repeat(16 * 1024 * 1024 + 1) }),
        },
      );
      assert.equal(response.status, 413);
      assert.deepEqual(await response.json(), { error: "Request body is too large" });
      assert.equal(accountLookups, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
