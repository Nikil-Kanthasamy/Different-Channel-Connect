import { parseRetryAfterMs, readProviderResponseBody, readProviderResponseJson } from "../email/http-response.js";

const LINKEDIN_ERROR_LIMIT = 16 * 1024;
const LINKEDIN_OAUTH_RESPONSE_LIMIT = 64 * 1024;
const LINKEDIN_PROFILE_RESPONSE_LIMIT = 256 * 1024;
const LINKEDIN_IMAGE_RESPONSE_LIMIT = 256 * 1024;

export class LinkedInApiError extends Error {
  readonly retryAfterMs?: number;

  constructor(public readonly status: number, message: string, retryAfter: string | null = null) {
    super(message);
    this.name = "LinkedInApiError";
    this.retryAfterMs = parseRetryAfterMs(retryAfter);
  }
}

export interface LinkedInProfile {
  id: string;
  name?: string;
  email?: string;
}
export interface LinkedInOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}
export interface LinkedInTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  refresh_token_expires_in?: number;
  scope?: string;
  token_type?: string;
}

export function getLinkedInOAuthConfig(env: NodeJS.ProcessEnv = process.env): LinkedInOAuthConfig | undefined {
  const { LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET, LINKEDIN_REDIRECT_URI } = env;
  if (!LINKEDIN_CLIENT_ID || !LINKEDIN_CLIENT_SECRET || !LINKEDIN_REDIRECT_URI) return undefined;
  return { clientId: LINKEDIN_CLIENT_ID, clientSecret: LINKEDIN_CLIENT_SECRET, redirectUri: LINKEDIN_REDIRECT_URI };
}

export function buildLinkedInAuthorizationUrl(input: {
  state: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const config = getLinkedInOAuthConfig(input.env);
  if (!config) throw new Error("LinkedIn OAuth is not configured");
  const scopes = ["openid", "profile", "email", "w_member_social"];
  if (input.env?.LINKEDIN_ORGANIZATION_PUBLISHING_ENABLED === "true") scopes.push("w_organization_social");
  const params = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    state: input.state,
    scope: scopes.join(" "),
  });
  return "https://www.linkedin.com/oauth/v2/authorization?" + params;
}

export async function exchangeLinkedInCode(input: {
  code: string;
  env?: NodeJS.ProcessEnv;
  fetcher?: typeof fetch;
}): Promise<LinkedInTokenResponse> {
  const config = getLinkedInOAuthConfig(input.env);
  if (!config) throw new Error("LinkedIn OAuth is not configured");
  const response = await (input.fetcher ?? fetch)("https://www.linkedin.com/oauth/v2/accessToken", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: config.redirectUri,
    }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const data = await readProviderResponseJson<LinkedInTokenResponse & { error?: string; error_description?: string }>(response, LINKEDIN_OAUTH_RESPONSE_LIMIT);
  if (!response.ok) throw new Error("LinkedIn token exchange failed: " + (data.error_description ?? data.error ?? response.status));
  if (!data.access_token) throw new Error("LinkedIn did not return an access token");
  return data;
}

export async function refreshLinkedInToken(input: {
  refreshToken: string;
  env?: NodeJS.ProcessEnv;
  fetcher?: typeof fetch;
}): Promise<LinkedInTokenResponse> {
  const config = getLinkedInOAuthConfig(input.env);
  if (!config) throw new Error("LinkedIn OAuth is not configured");
  if (!input.refreshToken.trim()) throw new Error("LinkedIn refresh token is required");
  const response = await (input.fetcher ?? fetch)("https://www.linkedin.com/oauth/v2/accessToken", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: input.refreshToken,
      client_id: config.clientId,
      client_secret: config.clientSecret,
    }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const data = await readProviderResponseJson<LinkedInTokenResponse & { error?: string; error_description?: string }>(response, LINKEDIN_OAUTH_RESPONSE_LIMIT);
  if (!response.ok) {
    throw new LinkedInApiError(response.status, "LinkedIn token refresh failed: " + (data.error_description ?? data.error ?? response.status), response.headers.get("retry-after"));
  }
  if (!data.access_token) throw new Error("LinkedIn did not return a refreshed access token");
  return data;
}

function apiVersion(value: string): string {
  if (!/^[0-9]{6}$/.test(value)) throw new Error("LINKEDIN_API_VERSION must use YYYYMM format");
  return value;
}

async function responseError(response: Response): Promise<string> {
  const body = await readProviderResponseBody(response, LINKEDIN_ERROR_LIMIT);
  try {
    const parsed = JSON.parse(body) as { message?: string; error_description?: string };
    return parsed.message ?? parsed.error_description ?? body.slice(0, 300);
  } catch {
    return body.slice(0, 300);
  }
}

/** Fetches the authenticated member identity using LinkedIn OpenID Connect. */
export async function getLinkedInProfile(accessToken: string, fetcher: typeof fetch = fetch): Promise<LinkedInProfile> {
  if (!accessToken.trim()) throw new Error("LinkedIn access token is required");
  const response = await fetcher("https://api.linkedin.com/v2/userinfo", {
    headers: { Authorization: "Bearer " + accessToken },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error("LinkedIn profile lookup failed (" + response.status + "): " + await responseError(response));
  const profile = await readProviderResponseJson<{ sub?: string; name?: string; email?: string }>(response, LINKEDIN_PROFILE_RESPONSE_LIMIT);
  if (!profile.sub || !/^[A-Za-z0-9_-]{3,200}$/.test(profile.sub)) throw new Error("LinkedIn profile response did not include a valid member ID");
  return { id: profile.sub, name: profile.name, email: profile.email };
}


/** Initializes and uploads an organization-owned image asset for a LinkedIn post. */
export async function uploadLinkedInOrganizationImage(input: {
  accessToken: string;
  organizationId: string;
  image: Uint8Array;
  mimeType: string;
  version: string;
}, fetcher: typeof fetch = fetch, polling: {
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  sleep?: (milliseconds: number) => Promise<void>;
} = {}): Promise<{ imageUrn: string }> {
  if (!input.accessToken.trim()) throw new Error("LinkedIn access token is required");
  if (!/^[0-9]{1,30}$/.test(input.organizationId)) throw new Error("LinkedIn organization ID is invalid");
  if (!input.image.byteLength || input.image.byteLength > 8 * 1024 * 1024) throw new Error("LinkedIn images must be between 1 byte and 8 MiB");
  if (!["image/jpeg", "image/png", "image/gif"].includes(input.mimeType)) throw new Error("LinkedIn images must be JPEG, PNG, or GIF");
  const version = apiVersion(input.version);
  const headers = {
    Authorization: "Bearer " + input.accessToken,
    "LinkedIn-Version": version,
    "X-Restli-Protocol-Version": "2.0.0",
  };
  const initialized = await fetcher("https://api.linkedin.com/rest/images?action=initializeUpload", {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({ initializeUploadRequest: { owner: "urn:li:organization:" + input.organizationId } }),
  });
  if (!initialized.ok) throw new LinkedInApiError(initialized.status, "LinkedIn image initialization failed (" + initialized.status + "): " + await responseError(initialized), initialized.headers.get("retry-after"));
  const payload = await readProviderResponseJson<{ value?: { uploadUrl?: string; image?: string } }>(initialized, LINKEDIN_IMAGE_RESPONSE_LIMIT);
  const uploadUrl = payload.value?.uploadUrl;
  const imageUrn = payload.value?.image;
  if (!uploadUrl || !imageUrn || !/^urn:li:image:[A-Za-z0-9_-]+$/.test(imageUrn)) {
    throw new Error("LinkedIn returned an invalid image upload initialization response");
  }
  const parsedUploadUrl = new URL(uploadUrl);
  if (parsedUploadUrl.protocol !== "https:" || parsedUploadUrl.username || parsedUploadUrl.password ||
      (parsedUploadUrl.port && parsedUploadUrl.port !== "443") ||
      !(parsedUploadUrl.hostname === "www.linkedin.com" || parsedUploadUrl.hostname.endsWith(".licdn.com"))) {
    throw new Error("LinkedIn returned an untrusted image upload URL");
  }
  const uploadBytes = new ArrayBuffer(input.image.byteLength);
  new Uint8Array(uploadBytes).set(input.image);
  const uploaded = await fetcher(parsedUploadUrl.toString(), {
    method: "PUT",
    headers: { "Content-Type": input.mimeType },
    body: new Blob([uploadBytes], { type: input.mimeType }),
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });
  if (!uploaded.ok) throw new LinkedInApiError(uploaded.status, "LinkedIn image upload failed (" + uploaded.status + "): " + await responseError(uploaded), uploaded.headers.get("retry-after"));

  // The Images API processes uploads asynchronously and cannot guarantee that the
  // asset is usable as soon as the byte-transfer request succeeds. Do not create a
  // post until LinkedIn reports AVAILABLE.
  const pollIntervalMs = polling.pollIntervalMs ?? 500;
  const maxPollAttempts = polling.maxPollAttempts ?? 20;
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 0) throw new Error("pollIntervalMs must be a non-negative integer");
  if (!Number.isSafeInteger(maxPollAttempts) || maxPollAttempts < 1 || maxPollAttempts > 60) throw new Error("maxPollAttempts must be between 1 and 60");
  const sleep = polling.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  for (let attempt = 0; attempt < maxPollAttempts; attempt += 1) {
    const statusResponse = await fetcher("https://api.linkedin.com/rest/images/" + encodeURIComponent(imageUrn), {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!statusResponse.ok) {
      throw new LinkedInApiError(statusResponse.status, "LinkedIn image status lookup failed (" + statusResponse.status + "): " + await responseError(statusResponse), statusResponse.headers.get("retry-after"));
    }
    const statusPayload = await readProviderResponseJson<{ status?: string }>(statusResponse, LINKEDIN_IMAGE_RESPONSE_LIMIT);
    if (statusPayload.status === "AVAILABLE") return { imageUrn };
    if (statusPayload.status === "PROCESSING_FAILED") {
      throw new Error("LinkedIn could not process the uploaded image");
    }
    if (statusPayload.status !== "PROCESSING" && statusPayload.status !== "WAITING_UPLOAD") {
      throw new Error("LinkedIn returned an unknown image processing status");
    }
    if (attempt + 1 < maxPollAttempts) await sleep(pollIntervalMs);
  }
  throw new Error("LinkedIn image is still processing; no post was created. Please retry shortly.");
}

/** Publishes an organization-authored organic post, optionally with one uploaded image. */
export async function createLinkedInOrganizationPost(input: {
  accessToken: string;
  organizationId: string;
  text: string;
  imageUrn?: string;
  version: string;
}, fetcher: typeof fetch = fetch): Promise<{ postId: string; acceptedAt: Date }> {
  if (!input.accessToken.trim()) throw new Error("LinkedIn access token is not configured");
  if (!/^[0-9]{1,30}$/.test(input.organizationId)) throw new Error("LinkedIn organization ID is invalid");
  if (!input.text.trim() || input.text.length > 3000) throw new Error("LinkedIn post text must contain between 1 and 3000 characters");
  if (input.imageUrn && !/^urn:li:image:[A-Za-z0-9_-]+$/.test(input.imageUrn)) throw new Error("LinkedIn image URN is invalid");
  const version = apiVersion(input.version);
  const body = {
    author: "urn:li:organization:" + input.organizationId,
    commentary: input.text,
    visibility: "PUBLIC",
    distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
    ...(input.imageUrn ? { content: { media: { title: "Image", id: input.imageUrn } } } : {}),
    lifecycleState: "PUBLISHED",
    isReshareDisabledByAuthor: false,
  };
  const response = await fetcher("https://api.linkedin.com/rest/posts", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + input.accessToken,
      "Content-Type": "application/json",
      "LinkedIn-Version": version,
      "X-Restli-Protocol-Version": "2.0.0",
    },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new LinkedInApiError(response.status, "LinkedIn organization post failed (" + response.status + "): " + await responseError(response), response.headers.get("retry-after"));
  const postId = response.headers.get("x-restli-id");
  if (!postId) throw new Error("LinkedIn accepted the organization post but did not return an x-restli-id");
  return { postId, acceptedAt: new Date() };
}

/** Publishes a text-only member post. Requires the self-service w_member_social permission. */
export async function createLinkedInMemberPost(input: {
  accessToken: string;
  memberId: string;
  text: string;
  version: string;
}, fetcher: typeof fetch = fetch): Promise<{ postId: string; acceptedAt: Date }> {
  if (!input.accessToken.trim()) throw new Error("LinkedIn access token is not configured");
  if (!/^[A-Za-z0-9_-]{3,200}$/.test(input.memberId)) throw new Error("LinkedIn member ID is invalid");
  if (!input.text.trim() || input.text.length > 3000) throw new Error("LinkedIn post text must contain between 1 and 3000 characters");
  const version = apiVersion(input.version);
  const response = await fetcher("https://api.linkedin.com/rest/posts", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + input.accessToken,
      "Content-Type": "application/json",
      "LinkedIn-Version": version,
      "X-Restli-Protocol-Version": "2.0.0",
    },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({
      author: "urn:li:person:" + input.memberId,
      commentary: input.text,
      visibility: "PUBLIC",
      distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: "PUBLISHED",
      isReshareDisabledByAuthor: false,
    }),
  });
  if (!response.ok) throw new LinkedInApiError(response.status, "LinkedIn post failed (" + response.status + "): " + await responseError(response), response.headers.get("retry-after"));
  const postId = response.headers.get("x-restli-id");
  if (!postId) throw new Error("LinkedIn accepted the post but did not return an x-restli-id");
  return { postId, acceptedAt: new Date() };
}
