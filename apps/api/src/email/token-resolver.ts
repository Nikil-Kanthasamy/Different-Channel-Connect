import { PrismaClient } from "@prisma/client";
import { decodeEncryptionKey, decryptSecret, encryptSecret } from "../security/token-crypto.js";

function open(cipher: Uint8Array): string {
  const payload = JSON.parse(Buffer.from(cipher).toString("utf8"));
  return decryptSecret(payload, decodeEncryptionKey());
}
function seal(value: string): Buffer {
  const payload = encryptSecret(value, decodeEncryptionKey(), process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1");
  return new Uint8Array(Buffer.from(JSON.stringify(payload), "utf8"));
}

export async function resolveEmailAccessToken(prisma: PrismaClient, channelAccountId: string): Promise<string> {
  const account = await prisma.channelAccount.findUnique({
    where: { id: channelAccountId },
    include: { credential: true },
  });
  const credential = account?.credential;
  if (!account || !credential?.accessTokenCipher) throw new Error("Mailbox credentials are missing");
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
  });
  const result = await response.json() as {
    access_token?: string; refresh_token?: string; expires_in?: number;
    error?: string; error_description?: string;
  };
  if (!response.ok || !result.access_token) {
    await prisma.channelAccount.update({
      where: { id: account.id },
      data: { status: "RECONNECT_REQUIRED" },
    });
    throw new Error(result.error_description ?? result.error ?? "Mailbox token refresh failed");
  }
  await prisma.encryptedCredential.update({
    where: { channelAccountId: account.id },
    data: {
      accessTokenCipher: seal(result.access_token),
      refreshTokenCipher: result.refresh_token ? seal(result.refresh_token) : undefined,
      expiresAt: result.expires_in ? new Date(Date.now() + result.expires_in * 1000) : null,
      encryptionKeyId: process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
    },
  });
  return result.access_token;
}
