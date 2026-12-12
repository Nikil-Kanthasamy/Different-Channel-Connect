import { Router, type RequestHandler } from "express";
import { Prisma, PrismaClient } from "@prisma/client";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { configuredProviderAccountMaximum, evaluateAccountCapacity, ProviderAccountCapacityError } from "../channels/capacity.js";
import { decodeActiveEncryptionKey, encryptSecret } from "../security/token-crypto.js";
import type { NativeImapSmtpCredentials } from "./native-imap-smtp-adapter.js";
import { resolvePublicMailHost } from "./native-imap-security.js";

const serverSchema = (ports: number[]) => ({
  host: (value: unknown): value is string => typeof value === "string" &&
    value.length <= 253 && /^[a-z0-9.-]+$/i.test(value) && !value.startsWith(".") &&
    !value.endsWith(".") && !value.includes(".."),
  port: (value: unknown): value is number => typeof value === "number" &&
    Number.isInteger(value) && ports.includes(value),
});

function seal(value: string): Uint8Array<ArrayBuffer> {
  const encrypted = encryptSecret(
    value,
    decodeActiveEncryptionKey(),
    process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
  );
  const encoded = Buffer.from(JSON.stringify(encrypted), "utf8");
  const result = new Uint8Array(encoded.byteLength);
  result.set(encoded);
  return result;
}

export function nativeImapConnectionErrorResponse(error: unknown): { status: number; error: string } {
  const isCapacityError = error instanceof ProviderAccountCapacityError;
  return {
    status: isCapacityError ? 409 : 400,
    error: isCapacityError
      ? "Mailbox account capacity reached."
      : "Could not verify the IMAP/SMTP connection. Check server, port, TLS and credentials.",
  };
}

export type NativeImapRouterDependencies = {
  resolvePublicMailHost: typeof resolvePublicMailHost;
  verifyImap: (target: Awaited<ReturnType<typeof resolvePublicMailHost>>, credentials: NativeImapSmtpCredentials["imap"]) => Promise<void>;
  verifySmtp: (target: Awaited<ReturnType<typeof resolvePublicMailHost>>, credentials: NativeImapSmtpCredentials["smtp"]) => Promise<void>;
};

const defaultNativeImapDependencies: NativeImapRouterDependencies = {
  resolvePublicMailHost,
  verifyImap: async (target, credentials) => {
    const client = new ImapFlow({
      host: target.address, port: credentials.port, secure: credentials.secure,
      doSTARTTLS: credentials.port === 143,
      auth: { user: credentials.username, pass: credentials.password },
      tls: { rejectUnauthorized: true, servername: credentials.host },
      connectionTimeout: 30_000, greetingTimeout: 15_000, socketTimeout: 60_000, logger: false,
    });
    client.on("error", () => undefined);
    await client.connect();
    await client.logout();
  },
  verifySmtp: async (target, credentials) => {
    const client = nodemailer.createTransport({
      host: target.address, port: credentials.port, secure: credentials.secure,
      requireTLS: !credentials.secure,
      auth: { user: credentials.username, pass: credentials.password },
      tls: { rejectUnauthorized: true, servername: credentials.host },
      connectionTimeout: 30_000, greetingTimeout: 15_000, socketTimeout: 60_000,
    });
    try { await client.verify(); } finally { client.close(); }
  },
};

export function createNativeImapRouter(
  prisma: PrismaClient,
  requireAuth: RequestHandler,
  dependencies: NativeImapRouterDependencies = defaultNativeImapDependencies,
): Router {
  const router = Router();
  router.post("/agents/:agentId/providers/imap_smtp/connect-native", requireAuth, async (request, response) => {
    const auth = request.auth;
    if (!auth) {
      response.status(401).json({ error: "Authentication required" });
      return;
    }
    const body = request.body as Record<string, unknown> | undefined;
    const emailAddress = typeof body?.emailAddress === "string" ? body.emailAddress.trim().toLowerCase() : "";
    const displayName = typeof body?.displayName === "string" ? body.displayName.trim().slice(0, 200) : undefined;
    const imap = body?.imap as Record<string, unknown> | undefined;
    const smtp = body?.smtp as Record<string, unknown> | undefined;
    const imapRules = serverSchema([993, 143]);
    const smtpRules = serverSchema([465, 587]);
    const validServer = (value: Record<string, unknown> | undefined, rules: ReturnType<typeof serverSchema>) =>
      Boolean(value && rules.host(value.host) && rules.port(value.port) &&
        typeof value.secure === "boolean" && typeof value.username === "string" &&
        value.username.length > 0 && value.username.length <= 320 &&
        typeof value.password === "string" && value.password.length > 0 && value.password.length <= 1024);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailAddress) ||
      !validServer(imap, imapRules) || !validServer(smtp, smtpRules) ||
      (imap?.port === 993 && imap.secure !== true) ||
      (imap?.port === 143 && imap.secure !== false) ||
      (smtp?.port === 465 && smtp.secure !== true) ||
      (smtp?.port === 587 && smtp.secure !== false)) {
      response.status(400).json({ error: "Invalid email address or IMAP/SMTP connection settings" });
      return;
    }
    const agent = await prisma.agent.findFirst({
      where: { id: String(request.params.agentId), tenantId: auth.tenantId },
      select: { id: true },
    });
    if (!agent) {
      response.status(404).json({ error: "Agent not found" });
      return;
    }
    try {
      decodeActiveEncryptionKey();
    } catch {
      response.status(503).json({ error: "Native mailbox encryption is not configured correctly" });
      return;
    }
    try {
      const imapTarget = await dependencies.resolvePublicMailHost(String(imap!.host));
      const smtpTarget = await dependencies.resolvePublicMailHost(String(smtp!.host));
      const credentials: NativeImapSmtpCredentials = {
        imap: {
          host: String(imap!.host), port: Number(imap!.port), secure: Boolean(imap!.secure),
          username: String(imap!.username), password: String(imap!.password),
        },
        smtp: {
          host: String(smtp!.host), port: Number(smtp!.port), secure: Boolean(smtp!.secure),
          username: String(smtp!.username), password: String(smtp!.password),
        },
      };
      await dependencies.verifyImap(imapTarget, credentials.imap);
      await dependencies.verifySmtp(smtpTarget, credentials.smtp);

      const provider = "IMAP_SMTP" as const;
      const externalAccountId = "native:" + emailAddress;
      const existing = await prisma.channelAccount.findUnique({
        where: { provider_externalAccountId: { provider, externalAccountId } },
        select: { id: true, tenantId: true, agentId: true, status: true },
      });
      if (existing && (existing.tenantId !== auth.tenantId || existing.agentId !== agent.id)) {
        response.status(409).json({ error: "This mailbox is already connected to another agent" });
        return;
      }
      const saved = await prisma.$transaction(async (tx) => {
        const lockKey = auth.tenantId + ":" + agent.id + ":imap_smtp";
        await tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", lockKey);
        const currentAccount = existing ? await tx.channelAccount.findUnique({ where: { id: existing.id }, select: { status: true } }) : null;
        if (!currentAccount || currentAccount.status === "DISCONNECTED") {
          const count = await tx.channelAccount.count({
            where: { tenantId: auth.tenantId, agentId: agent.id, provider, status: { not: "DISCONNECTED" } },
          });
          const maximum = configuredProviderAccountMaximum();
          const capacity = evaluateAccountCapacity({
            providerId: "imap_smtp", currentCount: count, requestedCount: 1, configuredMaximum: maximum,
          });
          if (!capacity?.allowed) throw new ProviderAccountCapacityError();
        }
        const account = existing
          ? await tx.channelAccount.update({
              where: { id: existing.id },
              data: {
                status: "CONNECTED", emailAddress, displayName: displayName || emailAddress,
                metadata: { transport: "native" } as Prisma.InputJsonValue, connectedAt: new Date(),
              },
            })
          : await tx.channelAccount.create({
              data: {
                tenantId: auth.tenantId, agentId: agent.id, provider, externalAccountId,
                emailAddress, displayName: displayName || emailAddress, status: "CONNECTED",
                metadata: { transport: "native" } as Prisma.InputJsonValue, connectedAt: new Date(),
              },
            });
        await tx.encryptedCredential.upsert({
          where: { channelAccountId: account.id },
          create: {
            channelAccountId: account.id, secretCipher: seal(JSON.stringify(credentials)),
            encryptionKeyId: process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1", scopes: [],
          },
          update: {
            secretCipher: seal(JSON.stringify(credentials)),
            encryptionKeyId: process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
          },
        });
        await tx.auditLog.create({
          data: {
            tenantId: auth.tenantId, agentId: agent.id, userId: auth.userId,
            action: "channel_account.connected", resourceType: "channel_account",
            resourceId: account.id,
            metadata: { provider: "imap_smtp", transport: "native", emailAddress } as Prisma.InputJsonValue,
          },
        });
        return account;
      });
      response.status(201).json({
        provider: "imap_smtp", accountId: saved.id, emailAddress: saved.emailAddress,
        status: saved.status, transport: "native",
      });
    } catch (error) {
      const safeError = nativeImapConnectionErrorResponse(error);
      response.status(safeError.status).json({ error: safeError.error });
    }
  });
  return router;
}
