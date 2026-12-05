import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Router, type RequestHandler } from "express";
import { Prisma, PrismaClient } from "@prisma/client";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { evaluateAccountCapacity } from "../channels/capacity.js";
import { decodeEncryptionKey, encryptSecret } from "../security/token-crypto.js";
import type { NativeImapSmtpCredentials } from "./native-imap-smtp-adapter.js";

const serverSchema = (ports: number[]) => ({
  host: (value: unknown): value is string => typeof value === "string" &&
    value.length <= 253 && /^[a-z0-9.-]+$/i.test(value) && !value.startsWith(".") &&
    !value.endsWith(".") && !value.includes(".."),
  port: (value: unknown): value is number => typeof value === "number" &&
    Number.isInteger(value) && ports.includes(value),
});

function isPrivateAddress(address: string): boolean {
  if (address.includes(":")) {
    const value = address.toLowerCase();
    return value === "::1" || value === "::" || value.startsWith("fc") ||
      value.startsWith("fd") || value.startsWith("fe80:") || value.startsWith("::ffff:127.");
  }
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  return parts[0] === 10 || parts[0] === 127 || parts[0] === 0 ||
    (parts[0] === 169 && parts[1] === 254) ||
    (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) ||
    (parts[0] === 192 && parts[1] === 168) || parts[0]! >= 224;
}

async function assertPublicMailHost(host: string): Promise<void> {
  if (isIP(host)) throw new Error("Mail server host must be a public DNS hostname, not an IP address");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Private mail server hostnames are not allowed");
  }
  const addresses = await lookup(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((item) => isPrivateAddress(item.address))) {
    throw new Error("Mail server host must resolve only to public IP addresses");
  }
}

function seal(value: string): Uint8Array<ArrayBuffer> {
  const encrypted = encryptSecret(
    value,
    decodeEncryptionKey(),
    process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
  );
  const encoded = Buffer.from(JSON.stringify(encrypted), "utf8");
  const result = new Uint8Array(encoded.byteLength);
  result.set(encoded);
  return result;
}

export function createNativeImapRouter(prisma: PrismaClient, requireAuth: RequestHandler): Router {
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
      await assertPublicMailHost(String(imap!.host));
      await assertPublicMailHost(String(smtp!.host));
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
      const imapClient = new ImapFlow({
        host: credentials.imap.host,
        port: credentials.imap.port,
        secure: credentials.imap.secure,
        doSTARTTLS: credentials.imap.port === 143,
        auth: { user: credentials.imap.username, pass: credentials.imap.password },
        tls: { rejectUnauthorized: true },
        logger: false,
      });
      imapClient.on("error", () => undefined);
      await imapClient.connect();
      await imapClient.logout();

      const smtpClient = nodemailer.createTransport({
        host: credentials.smtp.host,
        port: credentials.smtp.port,
        secure: credentials.smtp.secure,
        requireTLS: !credentials.smtp.secure,
        auth: { user: credentials.smtp.username, pass: credentials.smtp.password },
        tls: { rejectUnauthorized: true },
      });
      try {
        await smtpClient.verify();
      } finally {
        smtpClient.close();
      }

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
        if (!existing || existing.status === "DISCONNECTED") {
          const lockKey = auth.tenantId + ":" + agent.id + ":imap_smtp";
          await tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", lockKey);
          const count = await tx.channelAccount.count({
            where: { tenantId: auth.tenantId, agentId: agent.id, provider, status: { not: "DISCONNECTED" } },
          });
          const maximum = Number(process.env.MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT) || 10;
          const capacity = evaluateAccountCapacity({
            providerId: "imap_smtp", currentCount: count, requestedCount: 1, configuredMaximum: maximum,
          });
          if (!capacity?.allowed) throw new Error("Provider account capacity reached");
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
      const message = error instanceof Error ? error.message : "Could not connect native IMAP/SMTP mailbox";
      response.status(message.includes("capacity") ? 409 : 400).json({
        error: message.includes("capacity") ? message : "Could not verify the IMAP/SMTP connection. Check server, port, TLS and credentials.",
      });
    }
  });
  return router;
}
