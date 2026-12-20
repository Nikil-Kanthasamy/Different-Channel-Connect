import { createHmac, timingSafeEqual } from "node:crypto";
import { ProviderRateLimitError, readProviderErrorDetail } from "../email/http-response.js";

export interface WhatsAppTextSendInput {
  phoneNumberId: string;
  accessToken: string;
  recipient: string;
  text: string;
  idempotencyKey?: string;
  graphApiVersion: string;
}

export interface WhatsAppTextSendResult {
  externalMessageId: string;
  acceptedAt: Date;
}

export interface WhatsAppMediaSendInput extends Omit<WhatsAppTextSendInput, "text"> {
  media: {
    type: "image" | "video" | "audio" | "document";
    url?: string;
    mediaId?: string;
    fileName?: string;
    caption?: string;
  };
}

function validateMediaUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("WhatsApp media URL must be a valid HTTPS URL"); }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) {
    throw new Error("WhatsApp media URL must use HTTPS without credentials or a custom port");
  }
  return url.toString();
}

export interface WhatsAppMediaUploadInput {
  phoneNumberId: string;
  accessToken: string;
  bytes: Buffer;
  mimeType: string;
  fileName: string;
  graphApiVersion: string;
}

export interface WhatsAppMediaUploadResult {
  mediaId: string;
  mimeType: string;
  fileName: string;
  byteSize: number;
}

const WHATSAPP_UPLOAD_LIMIT = 20 * 1024 * 1024;
const WHATSAPP_RESPONSE_LIMIT = 16 * 1024;

function validateUploadMime(type: string): string {
  const mime = type.split(";")[0]?.trim().toLowerCase() ?? "";
  const allowed = new Set([
    "image/jpeg", "image/png", "video/mp4", "video/3gpp",
    "audio/aac", "audio/amr", "audio/mpeg", "audio/mp4", "audio/ogg",
    "application/pdf", "text/plain", "application/msword",
    "application/vnd.ms-excel", "application/vnd.ms-powerpoint",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ]);
  if (!allowed.has(mime)) throw new Error("WhatsApp does not support this media type");
  return mime;
}

/** Uploads a bounded file directly to Meta so it can be sent by media ID. */
export async function uploadWhatsAppMedia(
  input: WhatsAppMediaUploadInput,
  fetcher: typeof fetch = fetch,
): Promise<WhatsAppMediaUploadResult> {
  if (!input.phoneNumberId.trim() || !input.accessToken.trim()) {
    throw new Error("WhatsApp phone number ID and access token are required");
  }
  if (!Buffer.isBuffer(input.bytes) || input.bytes.length === 0 || input.bytes.length > WHATSAPP_UPLOAD_LIMIT) {
    throw new Error("WhatsApp uploads must be between 1 byte and 20 MB");
  }
  const mimeType = validateUploadMime(input.mimeType);
  const fileName = input.fileName.split(/[\\/]/).pop()?.replace(/[^\p{L}\p{N}._ -]/gu, "_").trim().slice(0, 180) || "attachment";
  const version = graphVersion(input.graphApiVersion);
  const form = new FormData();
  form.set("messaging_product", "whatsapp");
  form.set("type", mimeType);
  form.set("file", new Blob([new Uint8Array(input.bytes)], { type: mimeType }), fileName);
  const response = await fetcher(
    "https://graph.facebook.com/" + version + "/" + encodeURIComponent(input.phoneNumberId) + "/media",
    { method: "POST", headers: { Authorization: "Bearer " + input.accessToken }, body: form, redirect: "error", signal: AbortSignal.timeout(30_000) },
  );
  const body = await readProviderErrorDetail(response, WHATSAPP_RESPONSE_LIMIT);
  let data: { id?: string; error?: { message?: string } } = {};
  try { if (body) data = JSON.parse(body) as typeof data; } catch { /* Keep the bounded raw detail for the error below. */ }
  if (response.status === 429) {
    throw new ProviderRateLimitError("WhatsApp", response.headers.get("retry-after"), data.error?.message ?? body.slice(0, 400));
  }
  if (!response.ok || !data.id) {
    throw new Error("WhatsApp media upload " + response.status + ": " + (data.error?.message ?? body.slice(0, 400)));
  }
  return { mediaId: data.id, mimeType, fileName, byteSize: input.bytes.length };
}

/** Sends media hosted at a public HTTPS URL through Meta's WhatsApp Cloud API. */
export async function sendWhatsAppMedia(
  input: WhatsAppMediaSendInput,
  fetcher: typeof fetch = fetch,
): Promise<WhatsAppTextSendResult> {
  if (!input.phoneNumberId.trim() || !input.accessToken.trim()) {
    throw new Error("WhatsApp phone number ID and access token are required");
  }
  if (!/^\+?[1-9]\d{6,14}$/.test(input.recipient)) {
    throw new Error("WhatsApp recipient must be a phone number in international format");
  }
  if (Boolean(input.media.url) === Boolean(input.media.mediaId)) throw new Error("Provide exactly one WhatsApp media URL or uploaded media ID");
  const url = input.media.mediaId ? undefined : validateMediaUrl(input.media.url ?? "");
  if (input.media.mediaId && !/^[A-Za-z0-9_-]{1,256}$/.test(input.media.mediaId)) throw new Error("WhatsApp media ID is invalid");
  const caption = input.media.caption?.trim();
  if (caption && caption.length > 1024) throw new Error("WhatsApp media captions cannot exceed 1024 characters");
  if (input.media.type === "audio" && caption) throw new Error("WhatsApp audio messages do not support captions");
  const version = graphVersion(input.graphApiVersion);
  const mediaContent: Record<string, string> = input.media.mediaId ? { id: input.media.mediaId } : { link: url! };
  if (caption && input.media.type !== "audio") mediaContent.caption = caption;
  if (input.media.type === "document" && input.media.fileName) {
    mediaContent.filename = input.media.fileName.slice(0, 240);
  }
  const response = await fetcher(
    `https://graph.facebook.com/${version}/${encodeURIComponent(input.phoneNumberId)}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + input.accessToken,
        "Content-Type": "application/json",
        ...(input.idempotencyKey ? { "X-Idempotency-Key": input.idempotencyKey } : {}),
      },
      redirect: "error", signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: input.recipient.replace(/^\+/, ""),
        type: input.media.type,
        [input.media.type]: mediaContent,
      }),
    },
  );
  const body = await readProviderErrorDetail(response, WHATSAPP_RESPONSE_LIMIT);
  let data: { messages?: Array<{ id?: string }>; error?: { message?: string } } = {};
  try { if (body) data = JSON.parse(body) as typeof data; } catch { /* Keep the bounded raw detail for the error below. */ }
  if (response.status === 429) throw new ProviderRateLimitError("WhatsApp", response.headers.get("retry-after"), data.error?.message ?? body.slice(0, 400));
  if (!response.ok) throw new Error(`WhatsApp Cloud API ${response.status}: ${data.error?.message ?? body.slice(0, 400)}`);
  const messageId = data.messages?.[0]?.id;
  if (!messageId) throw new Error("WhatsApp Cloud API response did not include a message ID");
  return { externalMessageId: messageId, acceptedAt: new Date() };
}

function graphVersion(value: string): string {
  if (!/^v\d+\.\d+$/.test(value)) throw new Error("WHATSAPP_GRAPH_API_VERSION must look like vNN.N");
  return value;
}

/** Sends a text message directly through Meta's official WhatsApp Cloud API. */
export async function sendWhatsAppText(
  input: WhatsAppTextSendInput,
  fetcher: typeof fetch = fetch,
): Promise<WhatsAppTextSendResult> {
  if (!input.phoneNumberId.trim() || !input.accessToken.trim()) {
    throw new Error("WhatsApp phone number ID and access token are required");
  }
  if (!/^\+?[1-9]\d{6,14}$/.test(input.recipient)) {
    throw new Error("WhatsApp recipient must be a phone number in international format");
  }
  if (!input.text.trim() || input.text.length > 4096) {
    throw new Error("WhatsApp text must contain between 1 and 4096 characters");
  }
  const version = graphVersion(input.graphApiVersion);
  const response = await fetcher(
    `https://graph.facebook.com/${version}/${encodeURIComponent(input.phoneNumberId)}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + input.accessToken,
        "Content-Type": "application/json",
        ...(input.idempotencyKey ? { "X-Idempotency-Key": input.idempotencyKey } : {}),
      },
      redirect: "error", signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: input.recipient.replace(/^\+/, ""),
        type: "text",
        text: { preview_url: false, body: input.text },
      }),
    },
  );
  const body = await readProviderErrorDetail(response, WHATSAPP_RESPONSE_LIMIT);
  let data: { messages?: Array<{ id?: string }>; error?: { message?: string; code?: number } } = {};
  try { if (body) data = JSON.parse(body) as typeof data; } catch { /* Keep the bounded raw detail for the error below. */ }
  if (response.status === 429) {
    throw new ProviderRateLimitError("WhatsApp", response.headers.get("retry-after"), data.error?.message ?? body.slice(0, 400));
  }
  if (!response.ok) {
    throw new Error(`WhatsApp Cloud API ${response.status}: ${data.error?.message ?? body.slice(0, 400)}`);
  }
  const messageId = data.messages?.[0]?.id;
  if (!messageId) throw new Error("WhatsApp Cloud API response did not include a message ID");
  return { externalMessageId: messageId, acceptedAt: new Date() };
}

export function verifyMetaWebhookChallenge(
  mode: string | undefined,
  token: string | undefined,
  challenge: string | undefined,
  expectedToken: string,
): string | undefined {
  if (mode !== "subscribe" || !token || !challenge || !expectedToken) return undefined;
  const supplied = Buffer.from(token);
  const expected = Buffer.from(expectedToken);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return undefined;
  return challenge;
}

/** Verifies X-Hub-Signature-256 against the exact raw request body. */
export function verifyMetaWebhookSignature(
  rawBody: Buffer,
  signature: string | undefined,
  appSecret: string,
): boolean {
  if (!signature || !/^sha256=[a-f0-9]{64}$/i.test(signature) || !appSecret) return false;
  const expected = Buffer.from("sha256=" + createHmac("sha256", appSecret).update(rawBody).digest("hex"));
  const supplied = Buffer.from(signature);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

export interface WhatsAppInboundMessage {
  phoneNumberId: string;
  externalMessageId: string;
  sender: string;
  timestamp: Date;
  text?: string;
  type: string;
  senderName?: string;
  attachment?: { mediaId: string; fileName: string; mimeType?: string; byteSize?: number; caption?: string };
}

export function normalizeWhatsAppWebhook(payload: unknown): WhatsAppInboundMessage[] {
  if (typeof payload !== "object" || payload === null) return [];
  const entries = (payload as { entry?: unknown[] }).entry;
  if (!Array.isArray(entries)) return [];
  const normalized: WhatsAppInboundMessage[] = [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const changes = (entry as { changes?: unknown[] }).changes;
    if (!Array.isArray(changes)) continue;
    for (const change of changes) {
      if (typeof change !== "object" || change === null) continue;
      const value = (change as { value?: Record<string, unknown> }).value;
      if (!value || !Array.isArray(value.messages)) continue;
      const metadata = value.metadata as { phone_number_id?: string } | undefined;
      const contacts = Array.isArray(value.contacts) ? value.contacts as Array<{
        wa_id?: string; profile?: { name?: string };
      }> : [];
      for (const candidate of value.messages) {
        if (typeof candidate !== "object" || candidate === null) continue;
        const message = candidate as {
          id?: string; from?: string; timestamp?: string; type?: string;
          text?: { body?: string };
          image?: { id?: string; mime_type?: string; file_size?: number; caption?: string };
          video?: { id?: string; mime_type?: string; file_size?: number; caption?: string };
          audio?: { id?: string; mime_type?: string; file_size?: number };
          document?: { id?: string; mime_type?: string; file_size?: number; filename?: string; caption?: string };
          sticker?: { id?: string; mime_type?: string; file_size?: number };
        };
        if (!message.id || !message.from || !message.timestamp || !metadata?.phone_number_id) continue;
        const timestamp = new Date(Number(message.timestamp) * 1000);
        if (Number.isNaN(timestamp.getTime())) continue;
        const contact = contacts.find((item) => item.wa_id === message.from);
        const media: { id?: string; mime_type?: string; file_size?: number; filename?: string; caption?: string } | undefined =
          message.type === "image" ? message.image :
          message.type === "video" ? message.video :
          message.type === "audio" ? message.audio :
          message.type === "document" ? message.document :
          message.type === "sticker" ? message.sticker : undefined;
        const mediaId = media?.id;
        normalized.push({
          phoneNumberId: metadata.phone_number_id,
          externalMessageId: message.id,
          sender: message.from,
          timestamp,
          text: message.text?.body ?? media?.caption,
          type: message.type ?? "unknown",
          senderName: contact?.profile?.name,
          attachment: mediaId ? {
            mediaId,
            fileName: media?.filename || `whatsapp-${message.type}.${message.type === "image" ? "jpg" : message.type === "video" ? "mp4" : message.type === "audio" ? "bin" : message.type === "sticker" ? "webp" : "bin"}`,
            mimeType: media?.mime_type,
            byteSize: media?.file_size,
            caption: media?.caption,
          } : undefined,
        });
      }
    }
  }
  return normalized;
}

export interface WhatsAppDeliveryStatus {
  phoneNumberId: string;
  externalMessageId: string;
  status: string;
  timestamp: Date;
  recipient: string;
  errorCode?: string;
  errorTitle?: string;
}

export function normalizeWhatsAppStatuses(payload: unknown): WhatsAppDeliveryStatus[] {
  if (typeof payload !== "object" || payload === null) return [];
  const entries = (payload as { entry?: unknown[] }).entry;
  if (!Array.isArray(entries)) return [];
  const normalized: WhatsAppDeliveryStatus[] = [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const changes = (entry as { changes?: unknown[] }).changes;
    if (!Array.isArray(changes)) continue;
    for (const change of changes) {
      if (typeof change !== "object" || change === null) continue;
      const value = (change as { value?: Record<string, unknown> }).value;
      if (!value || !Array.isArray(value.statuses)) continue;
      const metadata = value.metadata as { phone_number_id?: string } | undefined;
      for (const candidate of value.statuses) {
        if (typeof candidate !== "object" || candidate === null) continue;
        const status = candidate as {
          id?: string; status?: string; timestamp?: string; recipient_id?: string;
          errors?: Array<{ code?: number; title?: string; message?: string }>;
        };
        if (!metadata?.phone_number_id || !status.id || !status.status || !status.timestamp || !status.recipient_id) continue;
        const timestamp = new Date(Number(status.timestamp) * 1000);
        if (Number.isNaN(timestamp.getTime())) continue;
        normalized.push({
          phoneNumberId: metadata.phone_number_id,
          externalMessageId: status.id,
          status: status.status,
          timestamp,
          recipient: status.recipient_id,
          errorCode: status.errors?.[0]?.code === undefined ? undefined : String(status.errors[0].code),
          errorTitle: status.errors?.[0]?.title ?? status.errors?.[0]?.message,
        });
      }
    }
  }
  return normalized;
}
