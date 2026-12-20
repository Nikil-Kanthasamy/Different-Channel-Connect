import { PrismaClient } from "@prisma/client";
import { readProviderResponseJson } from "./http-response.js";
import { decodeActiveEncryptionKey, decodeEncryptionKeyring, decryptSecret, encryptSecret } from "../security/token-crypto.js";

function open(cipher: Uint8Array): string {
  const payload = JSON.parse(Buffer.from(cipher).toString("utf8"));
  return decryptSecret(payload, decodeEncryptionKeyring());
}
function seal(value: string) {
  const payload = encryptSecret(value, decodeActiveEncryptionKey(), process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1");
  return new Uint8Array(Buffer.from(JSON.stringify(payload), "utf8"));
}

export async function markEmailReconnectRequired(
  prisma: PrismaClient,
  account: { id: string; tenantId: string; agentId: string; provider: "GMAIL" | "OUTLOOK" },
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const lockKey = account.tenantId + ":" + account.agentId + ":" + account.provider.toLowerCase();
    await tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", lockKey);
    const updated = await tx.channelAccount.updateMany({
      where: {
        id: account.id,
        tenantId: account.tenantId,
        agentId: account.agentId,
        provider: account.provider,
        status: "CONNECTED",
      },
      data: { status: "RECONNECT_REQUIRED", syncRetryAttempts: 0, syncRetryAt: null },
    });
    return updated.count === 1;
  });
}

export async function resolveEmailAccessToken(prisma: PrismaClient, channelAccountId: string): Promise<string> {
  const account = await prisma.channelAccount.findUnique({
    where: { id: channelAccountId },
    include: { credential: true },
  });
  const credential = account?.credential;
  if (!account || account.status !== "CONNECTED" || !credential?.accessTokenCipher) throw new Error("Connected mailbox credentials are missing");
  const expiresSoon = credential.expiresAt && credential.expiresAt.getTime() <= Date.now() + 120_000;
  if (!expiresSoon) return open(credential.accessTokenCipher);
  if (!credential.refreshTokenCipher) throw new Error("Mailbox authorization expired; reconnect the account");

  const provider = account.provider;
  const google = provider === "GMAIL";
  if (!google && provider !== "OUTLOOK") throw new Error("Email provider is not supported by this token resolver");
  const clientId = google ? process.env.GOOGLE_CLIENT_ID : process.env.MICROSOFT_CLIENT_ID;
  const clientSecret = google ? process.env.GOOGLE_CLIENT_SECRET : process.env.MICROSOFT_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new Error("OAuth client configuration is missing");

  const refreshToken = open(credential.refreshTokenCipher);
  const body: Record<string, string> = {
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  };
  const tokenUrl = google
    ? "https://oauth2.googleapis.com/token"
    : "https://login.microsoftonline.com/common/oauth2/v2.0/token";
  if (!google) body.scope = "openid profile email offline_access User.Read Mail.ReadWrite Mail.Send";

  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const result = await readProviderResponseJson<{
    access_token?: string; refresh_token?: string; expires_in?: number;
    error?: string; error_description?: string;
  }>(response, 64 * 1024);
  if (response.ok && result.access_token &&
      (typeof result.expires_in !== "number" || !Number.isSafeInteger(result.expires_in) || result.expires_in <= 0)) {
    throw new Error("Mailbox token refresh response did not include a valid expiry lifetime");
  }
  const latestCredential = await prisma.encryptedCredential.findUnique({
    where: { channelAccountId: account.id },
  });
  const sameCredential = Boolean(
    latestCredential?.accessTokenCipher && credential.accessTokenCipher &&
    Buffer.from(latestCredential.accessTokenCipher).equals(Buffer.from(credential.accessTokenCipher)) &&
    Buffer.from(latestCredential.refreshTokenCipher ?? []).equals(Buffer.from(credential.refreshTokenCipher ?? [])),
  );
  const concurrentToken = latestCredential?.accessTokenCipher && latestCredential.expiresAt &&
    latestCredential.expiresAt.getTime() > Date.now() + 120_000
      ? open(latestCredential.accessTokenCipher)
      : undefined;
  if (!response.ok || !result.access_token) {
    // A parallel request may have already rotated this credential. Never mark
    // that successfully refreshed account as requiring reconnection.
    if (!sameCredential && concurrentToken) return concurrentToken;
    if (sameCredential) {
      await markEmailReconnectRequired(prisma, {
        id: account.id, tenantId: account.tenantId, agentId: account.agentId,
        provider: account.provider as "GMAIL" | "OUTLOOK",
      });
    }
    throw new Error(result.error_description ?? result.error ?? "Mailbox token refresh failed");
  }
  const updated = await prisma.encryptedCredential.updateMany({
    where: {
      channelAccountId: account.id,
      accessTokenCipher: credential.accessTokenCipher,
      refreshTokenCipher: credential.refreshTokenCipher,
    },
    data: {
      accessTokenCipher: seal(result.access_token),
      refreshTokenCipher: result.refresh_token ? seal(result.refresh_token) : undefined,
      expiresAt: result.expires_in ? new Date(Date.now() + result.expires_in * 1000) : null,
      encryptionKeyId: process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
    },
  });
  if (updated.count === 1) return result.access_token;
  const refreshed = await prisma.encryptedCredential.findUnique({
    where: { channelAccountId: account.id },
  });
  if (refreshed?.accessTokenCipher && refreshed.expiresAt &&
      refreshed.expiresAt.getTime() > Date.now() + 120_000) {
    return open(refreshed.accessTokenCipher);
  }
  throw new Error("Mailbox credentials changed during token refresh; retry the request");
}

export interface NativeImapSmtpCredentials {
  imap: { host: string; port: number; secure: boolean; username: string; password: string };
  smtp: { host: string; port: number; secure: boolean; username: string; password: string };
}

export async function resolveNativeImapSmtpCredentials(
  prisma: PrismaClient,
  channelAccountId: string,
): Promise<NativeImapSmtpCredentials> {
  const account = await prisma.channelAccount.findUnique({
    where: { id: channelAccountId },
    include: { credential: true },
  });
  if (account?.provider !== "IMAP_SMTP" || account.status !== "CONNECTED" || !account.credential?.secretCipher) {
    throw new Error("Native IMAP/SMTP credentials are missing");
  }
  const value = JSON.parse(open(account.credential.secretCipher)) as Partial<NativeImapSmtpCredentials>;
  const validServer = (server: unknown): server is NativeImapSmtpCredentials["imap"] => {
    if (!server || typeof server !== "object") return false;
    const item = server as Record<string, unknown>;
    return typeof item.host === "string" && typeof item.port === "number" &&
      Number.isInteger(item.port) && item.port > 0 && item.port <= 65535 &&
      typeof item.secure === "boolean" && typeof item.username === "string" &&
      typeof item.password === "string";
  };
  if (!validServer(value.imap) || !validServer(value.smtp)) {
    throw new Error("Stored native IMAP/SMTP credentials are invalid");
  }
  return { imap: value.imap, smtp: value.smtp };
}
