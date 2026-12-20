import { createHmac, timingSafeEqual } from "node:crypto";
import { ProviderRateLimitError, readProviderResponseBody } from "../email/http-response.js";

const INSTAGRAM_RESPONSE_LIMIT = 1024 * 1024;

export interface InstagramProfile {
  id: string;
  username?: string;
}

export interface InstagramSendInput {
  instagramUserId: string;
  accessToken: string;
  recipientId: string;
  text: string;
  graphApiVersion: string;
}

function graphVersion(value: string): string {
  if (!/^v\d+\.\d+$/.test(value)) throw new Error("INSTAGRAM_GRAPH_API_VERSION must look like vNN.N");
  return value;
}

async function readJson<T>(response: Response): Promise<T & { error?: { message?: string; code?: number; error_subcode?: number } }> {
  const body = await readProviderResponseBody(response, response.ok ? INSTAGRAM_RESPONSE_LIMIT : 16 * 1024);
  let data: T & { error?: { message?: string; code?: number; error_subcode?: number } };
  try { data = (body ? JSON.parse(body) : {}) as T & { error?: { message?: string; code?: number; error_subcode?: number } }; }
  catch { throw new Error("Instagram returned an invalid JSON response"); }
  if (!response.ok && data.error?.code === 100 && data.error.error_subcode === 2534037) {
    throw new Error("Instagram conversation is currently controlled by Meta Business Agent. Wait until the messaging_handovers webhook reports pass_thread_control before replying; do not retry this send automatically.");
  }
  if (response.status === 429) throw new ProviderRateLimitError("Instagram", response.headers.get("retry-after"), data.error?.message ?? body.slice(0, 300));
  if (!response.ok) throw new Error("Instagram API " + response.status + ": " + (data.error?.message ?? body.slice(0, 300)));
  return data;
}

/** Verifies an Instagram professional-account token against Instagram Login. */
export async function getInstagramProfile(
  accessToken: string,
  graphApiVersion: string,
  fetcher: typeof fetch = fetch,
): Promise<InstagramProfile> {
  if (!accessToken.trim()) throw new Error("Instagram access token is required");
  const version = graphVersion(graphApiVersion);
  const url = new URL("https://graph.instagram.com/" + version + "/me");
  url.searchParams.set("fields", "user_id,username");
  const data = await readJson<{ user_id?: string; id?: string; username?: string }>(await fetcher(url, {
    headers: { Authorization: "Bearer " + accessToken },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  }));
  const id = data.user_id ?? data.id;
  if (!id || !/^\d{5,32}$/.test(id)) throw new Error("Instagram profile response did not include a valid professional account ID");
  return { id, username: data.username };
}

/** Sends a reply to a person who has already initiated an Instagram conversation. */
export async function sendInstagramText(
  input: InstagramSendInput,
  fetcher: typeof fetch = fetch,
): Promise<{ externalMessageId: string; acceptedAt: Date }> {
  if (!input.instagramUserId.trim() || !input.accessToken.trim()) throw new Error("Instagram account ID and access token are required");
  if (!/^\d{5,32}$/.test(input.recipientId)) throw new Error("Instagram recipient ID is invalid");
  if (!input.text.trim() || input.text.length > 1000) throw new Error("Instagram message text must contain between 1 and 1000 characters");
  const version = graphVersion(input.graphApiVersion);
  const response = await fetcher("https://graph.instagram.com/" + version + "/" + encodeURIComponent(input.instagramUserId) + "/messages", {
    method: "POST",
    headers: { Authorization: "Bearer " + input.accessToken, "Content-Type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({ recipient: { id: input.recipientId }, message: { text: input.text } }),
  });
  const data = await readJson<{ message_id?: string; recipient_id?: string }>(response);
  if (!data.message_id) throw new Error("Instagram API response did not include a message ID");
  return { externalMessageId: data.message_id, acceptedAt: new Date() };
}


export interface InstagramReactionInput {
  instagramUserId: string;
  accessToken: string;
  recipientId: string;
  messageId: string;
  action: "react" | "unreact";
  emoji?: string;
  graphApiVersion: string;
}

/** Adds, changes, or removes the professional account's reaction to an inbound message. */
export async function sendInstagramReaction(
  input: InstagramReactionInput,
  fetcher: typeof fetch = fetch,
): Promise<{ acceptedAt: Date }> {
  if (!input.instagramUserId.trim() || !input.accessToken.trim()) throw new Error("Instagram account ID and access token are required");
  if (!/^\d{5,32}$/.test(input.recipientId)) throw new Error("Instagram recipient ID is invalid");
  if (!input.messageId.trim() || input.messageId.length > 512) throw new Error("Instagram message ID is invalid");
  if (input.action === "react" && (!input.emoji || input.emoji.length > 16 || !/\p{Extended_Pictographic}/u.test(input.emoji))) {
    throw new Error("A valid emoji is required to react to an Instagram message");
  }
  const version = graphVersion(input.graphApiVersion);
  const body = input.action === "react"
    ? { recipient: { id: input.recipientId }, sender_action: "react", payload: { message_id: input.messageId, reaction: input.emoji } }
    : { recipient: { id: input.recipientId }, sender_action: "unreact", payload: { message_id: input.messageId } };
  await readJson<Record<string, unknown>>(await fetcher(
    "https://graph.instagram.com/" + version + "/" + encodeURIComponent(input.instagramUserId) + "/messages",
    {
      method: "POST",
      headers: { Authorization: "Bearer " + input.accessToken, "Content-Type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify(body),
    },
  ));
  return { acceptedAt: new Date() };
}

export interface InstagramInboundAttachment {
  type: string;
  url?: string;
  mediaId?: string;
  title?: string;
}

export interface InstagramInboundMessage {
  instagramUserId: string;
  senderId: string;
  externalMessageId: string;
  timestamp: Date;
  text?: string;
  attachments: InstagramInboundAttachment[];
  unsupported: boolean;
  adminText?: string;
  handoffReason?: string;
}

const INSTAGRAM_ATTACHMENT_TYPES = new Set(["image", "video", "audio", "file", "ig_post", "ig_reel", "reel", "story_mention", "ephemeral", "media", "story", "ig_story", "share"]);

/** Extracts supported message attachments without trusting arbitrary webhook fields as URLs. */
function normalizeInstagramAttachments(value: unknown): InstagramInboundAttachment[] {
  if (!Array.isArray(value)) return [];
  const output: InstagramInboundAttachment[] = [];
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as { type?: unknown; payload?: { url?: unknown; ig_post_media_id?: unknown; title?: unknown } };
    if (typeof item.type !== "string" || !INSTAGRAM_ATTACHMENT_TYPES.has(item.type)) continue;
    const payload = item.payload;
    const url = typeof payload?.url === "string" ? payload.url : undefined;
    const mediaId = typeof payload?.ig_post_media_id === "string" ? payload.ig_post_media_id : undefined;
    const title = typeof payload?.title === "string" ? payload.title.slice(0, 1000) : undefined;
    const safeUrl = ["ephemeral", "story", "ig_story", "story_mention", "media"].includes(item.type) ? undefined : url;
    output.push({ type: item.type, ...(safeUrl ? { url: safeUrl } : {}), ...(mediaId ? { mediaId } : {}), ...(title ? { title } : {}) });
  }
  return output;
}

/** Normalizes Instagram Login messaging webhook events; ignores delivery-only events. */
export function normalizeInstagramWebhook(payload: unknown): InstagramInboundMessage[] {
  if (typeof payload !== "object" || payload === null) return [];
  const root = payload as { object?: string; entry?: unknown[] };
  if (root.object !== "instagram") return [];
  const entries = root.entry;
  if (!Array.isArray(entries)) return [];
  const output: InstagramInboundMessage[] = [];
  for (const item of entries) {
    if (typeof item !== "object" || item === null) continue;
    const entry = item as { id?: string; messaging?: unknown[] };
    if (!entry.id || !Array.isArray(entry.messaging)) continue;
    for (const raw of entry.messaging) {
      if (typeof raw !== "object" || raw === null) continue;
      const event = raw as {
        sender?: { id?: string }; timestamp?: number;
        message?: { mid?: string; text?: string; admin_text?: string; handoff_reason?: string; is_echo?: boolean; is_unsupported?: boolean; attachments?: unknown };
      };
      if (!event.sender?.id || !event.message?.mid || event.message.is_echo) continue;
      const attachments = normalizeInstagramAttachments(event.message.attachments);
      const text = typeof event.message.text === "string" ? event.message.text : undefined;
      const adminText = typeof event.message.admin_text === "string" ? event.message.admin_text.slice(0, 2000) : undefined;
      const handoffReason = typeof event.message.handoff_reason === "string" ? event.message.handoff_reason.slice(0, 80) : undefined;
      if (!text && !adminText && attachments.length === 0 && !event.message.is_unsupported) continue;
      const timestamp = new Date(Number(event.timestamp));
      if (Number.isNaN(timestamp.getTime())) continue;
      output.push({
        instagramUserId: entry.id,
        senderId: event.sender.id,
        externalMessageId: event.message.mid,
        timestamp,
        ...(text ? { text } : {}),
        attachments,
        unsupported: event.message.is_unsupported === true || attachments.some((item) => ["ephemeral", "story", "ig_story", "story_mention", "media"].includes(item.type)),
        ...(adminText ? { adminText } : {}),
        ...(handoffReason ? { handoffReason } : {}),
      });
    }
  }
  return output;
}


export interface InstagramInboundReaction {
  instagramUserId: string;
  senderId: string;
  targetMessageId: string;
  action: "react" | "unreact";
  reaction?: string;
  emoji?: string;
  timestamp: Date;
}

/** Normalizes customer reaction webhooks without treating them as new messages. */
export function normalizeInstagramReactionWebhook(payload: unknown): InstagramInboundReaction[] {
  if (typeof payload !== "object" || payload === null) return [];
  const root = payload as { object?: string; entry?: unknown[] };
  if (root.object !== "instagram" || !Array.isArray(root.entry)) return [];
  const output: InstagramInboundReaction[] = [];
  for (const rawEntry of root.entry) {
    if (typeof rawEntry !== "object" || rawEntry === null) continue;
    const entry = rawEntry as { id?: string; messaging?: unknown[] };
    if (!entry.id || !Array.isArray(entry.messaging)) continue;
    for (const rawEvent of entry.messaging) {
      if (typeof rawEvent !== "object" || rawEvent === null) continue;
      const event = rawEvent as {
        sender?: { id?: string };
        timestamp?: number;
        reaction?: { mid?: string; action?: string; reaction?: string; emoji?: string };
      };
      const reaction = event.reaction;
      if (!event.sender?.id || !reaction?.mid || (reaction.action !== "react" && reaction.action !== "unreact")) continue;
      const timestamp = new Date(Number(event.timestamp));
      if (Number.isNaN(timestamp.getTime())) continue;
      output.push({
        instagramUserId: entry.id,
        senderId: event.sender.id,
        targetMessageId: reaction.mid,
        action: reaction.action,
        ...(typeof reaction.reaction === "string" ? { reaction: reaction.reaction } : {}),
        ...(typeof reaction.emoji === "string" ? { emoji: reaction.emoji.slice(0, 16) } : {}),
        timestamp,
      });
    }
  }
  return output;
}

export function verifyInstagramWebhookSignature(rawBody: Buffer, signature: string | undefined, appSecret: string): boolean {
  if (!signature || !/^sha256=[a-f0-9]{64}$/i.test(signature) || !appSecret) return false;
  const expected = Buffer.from("sha256=" + createHmac("sha256", appSecret).update(rawBody).digest("hex"));
  const supplied = Buffer.from(signature);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}


export interface InstagramTokenRefreshResult {
  accessToken: string;
  expiresIn: number;
}

/**
 * Refreshes an unexpired Instagram Login long-lived token.
 * Meta requires the token to be at least 24 hours old and the
 * instagram_business_basic permission to be granted.
 */
export async function refreshInstagramLongLivedToken(
  accessToken: string,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<InstagramTokenRefreshResult> {
  if (!accessToken.trim() || accessToken.length > 4096) {
    throw new Error("Instagram access token is required");
  }
  const url = new URL("https://graph.instagram.com/refresh_access_token");
  url.searchParams.set("grant_type", "ig_refresh_token");
  url.searchParams.set("access_token", accessToken);
  const timeoutSignal = AbortSignal.timeout(30_000);
  const requestSignal = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;
  const data = await readJson<{ access_token?: string; token_type?: string; expires_in?: number }>(
    await fetcher(url, { method: "GET", redirect: "error", signal: requestSignal }),
  );
  if (typeof data.access_token !== "string" || data.access_token.length < 20 || data.access_token.length > 4096) {
    throw new Error("Instagram token refresh response did not include a valid access token");
  }
  if (typeof data.expires_in !== "number" || !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0) {
    throw new Error("Instagram token refresh response did not include a valid expiry lifetime");
  }
  if (data.token_type && data.token_type.toLowerCase() !== "bearer") {
    throw new Error("Instagram token refresh returned an unsupported token type");
  }
  return { accessToken: data.access_token, expiresIn: data.expires_in };
}
