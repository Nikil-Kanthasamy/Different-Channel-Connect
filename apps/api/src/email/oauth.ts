import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { ProviderRateLimitError, readProviderErrorDetail, readProviderResponseJson } from "./http-response.js";
import {
  getGoogleOAuthConfig,
  getMicrosoftOAuthConfig,
} from "./oauth-config.js";

export interface OAuthStatePayload {
  tenantId: string;
  agentId: string;
  nonce: string;
  expiresAt: number;
}
export interface OAuthTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
}

export class ProviderAuthorizationError extends Error {
  constructor(readonly provider: "gmail" | "outlook", readonly status: 401 | 403) {
    super("Email provider rejected mailbox authorization");
    this.name = "ProviderAuthorizationError";
  }
}

function base64url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}
export function createPkcePair() {
  const verifier = base64url(randomBytes(48));
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}
export function createOAuthState(
  payload: Omit<OAuthStatePayload, "nonce" | "expiresAt">,
  secret: string,
  now = Date.now(),
): { state: string; nonce: string } {
  if (secret.length < 32) throw new Error("OAuth state signing secret must be at least 32 characters");
  const nonce = base64url(randomBytes(24));
  const body = base64url(JSON.stringify({
    ...payload,
    nonce,
    expiresAt: now + 10 * 60 * 1000,
  }));
  const signature = createHmac("sha256", secret).update(body).digest();
  return { state: body + "." + base64url(signature), nonce };
}
export function verifyOAuthState(
  state: string,
  secret: string,
  now = Date.now(),
): OAuthStatePayload {
  if (secret.length < 32) throw new Error("OAuth state signing secret must be at least 32 characters");
  if (typeof state !== "string" || state.length > 4096 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(state)) {
    throw new Error("Invalid OAuth state");
  }
  const [body, signature] = state.split(".");
  if (!body || !signature) throw new Error("Invalid OAuth state");
  const expected = createHmac("sha256", secret).update(body).digest();
  const actual = Buffer.from(signature, "base64url");
  if (actual.toString("base64url") !== signature || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new Error("Invalid OAuth state signature");
  }
  const decodedBody = Buffer.from(body, "base64url");
  if (decodedBody.toString("base64url") !== body) throw new Error("Invalid OAuth state payload");
  const payload = JSON.parse(decodedBody.toString("utf8")) as OAuthStatePayload;
  if (
    !payload ||
    typeof payload.tenantId !== "string" || !payload.tenantId || payload.tenantId.length > 128 ||
    typeof payload.agentId !== "string" || !payload.agentId || payload.agentId.length > 128 ||
    typeof payload.nonce !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(payload.nonce) ||
    !Number.isSafeInteger(payload.expiresAt)
  ) {
    throw new Error("Invalid OAuth state payload");
  }
  if (payload.expiresAt <= now) throw new Error("OAuth state expired");
  return payload;
}

export function buildGoogleAuthorizationUrl(input: {
  state: string;
  codeChallenge: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const config = getGoogleOAuthConfig(input.env);
  if (!config) throw new Error("Google OAuth is not configured");
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: "code",
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    scope: [
      "openid",
      "email",
      "profile",
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/gmail.send",
      "https://www.googleapis.com/auth/gmail.modify",
    ].join(" "),
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: "S256",
  });
  return "https://accounts.google.com/o/oauth2/v2/auth?" + params;
}

export function buildMicrosoftAuthorizationUrl(input: {
  state: string;
  codeChallenge: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const config = getMicrosoftOAuthConfig(input.env);
  if (!config) throw new Error("Microsoft OAuth is not configured");
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: "code",
    response_mode: "query",
    scope: [
      "openid",
      "profile",
      "email",
      "offline_access",
      "User.Read",
      "Mail.ReadWrite",
      "Mail.Send",
    ].join(" "),
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: "S256",
  });
  return "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?" + params;
}

async function exchangeCode(input: {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  code: string;
  codeVerifier: string;
  fetcher?: typeof fetch;
}): Promise<OAuthTokenResponse> {
  const response = await (input.fetcher ?? fetch)(input.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: input.clientId,
      client_secret: input.clientSecret,
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 429) {
    const detail = await readProviderErrorDetail(response);
    throw new ProviderRateLimitError("Email OAuth token exchange", response.headers.get("retry-after"), detail || "provider rate limit");
  }
  const data = await readProviderResponseJson<OAuthTokenResponse & { error?: string; error_description?: string }>(response, 64 * 1024);
  if (!response.ok) throw new Error("OAuth token exchange failed: " + (data.error_description ?? data.error ?? response.status));
  if (!data.access_token) throw new Error("OAuth provider returned no access token");
  return data;
}

export async function exchangeGoogleCode(input: {
  code: string; codeVerifier: string; env?: NodeJS.ProcessEnv; fetcher?: typeof fetch;
}): Promise<OAuthTokenResponse> {
  const config = getGoogleOAuthConfig(input.env);
  if (!config) throw new Error("Google OAuth is not configured");
  return exchangeCode({
    tokenUrl: "https://oauth2.googleapis.com/token",
    ...config,
    code: input.code,
    codeVerifier: input.codeVerifier,
    fetcher: input.fetcher,
  });
}

export async function exchangeMicrosoftCode(input: {
  code: string; codeVerifier: string; env?: NodeJS.ProcessEnv; fetcher?: typeof fetch;
}): Promise<OAuthTokenResponse> {
  const config = getMicrosoftOAuthConfig(input.env);
  if (!config) throw new Error("Microsoft OAuth is not configured");
  return exchangeCode({
    tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    ...config,
    code: input.code,
    codeVerifier: input.codeVerifier,
    fetcher: input.fetcher,
  });
}

export async function fetchEmailOAuthProfile(
  provider: "gmail" | "outlook",
  accessToken: string,
  fetcher: typeof fetch = fetch,
): Promise<Record<string, unknown>> {
  const url = provider === "gmail"
    ? "https://gmail.googleapis.com/gmail/v1/users/me/profile"
    : "https://graph.microsoft.com/v1.0/me?$select=id,displayName,mail,userPrincipalName";
  const response = await fetcher(url, {
    headers: { Authorization: "Bearer " + accessToken },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 429) {
    const detail = await readProviderErrorDetail(response);
    throw new ProviderRateLimitError("Email OAuth profile", response.headers.get("retry-after"), detail || "provider rate limit");
  }
  if (response.status === 401 || response.status === 403) {
    throw new ProviderAuthorizationError(provider, response.status);
  }
  if (!response.ok) throw new Error("Could not retrieve mailbox profile");
  return await readProviderResponseJson<Record<string, unknown>>(response, 256 * 1024);
}
