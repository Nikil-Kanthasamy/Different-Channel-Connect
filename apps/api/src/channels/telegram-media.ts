import { randomUUID } from "node:crypto";
import path from "node:path";
import { readProviderResponseJson } from "../email/http-response.js";
import { Router, type RequestHandler } from "express";
import { PrismaClient, Provider } from "@prisma/client";
import { createTelegramMediaStorage, type MediaStorage } from "./media-storage.js";

export const TELEGRAM_MAX_FILE_BYTES = 20 * 1024 * 1024;
const STORAGE_DIR = path.resolve(process.env.TELEGRAM_MEDIA_DIR || "./var/telegram-media");

function isSafeMimeType(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/.test(value);
}

export type TelegramFile = { file_id: string; file_unique_id?: string; file_size?: number; file_name?: string; mime_type?: string };
export type TelegramMessage = {
  message_id?: number;
  date?: number;
  text?: string;
  caption?: string;
  chat?: { id?: number | string; title?: string };
  sender_chat?: { id?: number | string; title?: string };
  from?: { id?: number; first_name?: string; last_name?: string; username?: string };
  document?: TelegramFile;
  photo?: TelegramFile[];
  video?: TelegramFile;
  audio?: TelegramFile;
  voice?: TelegramFile;
  video_note?: TelegramFile;
  animation?: TelegramFile;
  sticker?: TelegramFile;
};

function safeFileName(value: string | undefined, fallback: string): string {
    const cleaned = path.basename(value || fallback).replace(/[^\p{L}\p{N}._ -]/gu, "_").trim();
  return cleaned && cleaned !== "." ? cleaned.slice(0, 180) : fallback;
}

export function extractTelegramFile(message: TelegramMessage): {
  fileId: string; fileUniqueId: string; fileName: string; mimeType?: string; byteSize?: number;
} | undefined {
  const file = message.document ?? message.video ?? message.audio ?? message.voice ??
    message.video_note ?? message.animation ?? message.sticker ??
    (Array.isArray(message.photo) ? [...message.photo].sort((a, b) => (b.file_size ?? 0) - (a.file_size ?? 0))[0] : undefined);
  if (!file?.file_id) return undefined;
  const typeFallback = message.photo ? "image.jpg" : message.video ? "video.mp4" :
    message.audio ? "audio" : message.voice ? "voice.ogg" :
    message.video_note ? "video-note.mp4" : message.animation ? "animation.gif" :
    message.sticker ? "sticker.webp" : "attachment";
  return {
    fileId: file.file_id,
    fileUniqueId: file.file_unique_id || file.file_id,
    fileName: safeFileName(file.file_name, typeFallback),
    mimeType: file.mime_type || (message.photo ? "image/jpeg" : message.video ? "video/mp4" :
      message.voice ? "audio/ogg" : message.video_note ? "video/mp4" :
      message.animation ? "image/gif" : message.sticker ? "image/webp" : undefined),
    byteSize: file.file_size,
  };
}

/** Fetches Telegram media server-side and stores it under an opaque, non-user-controlled key. */
export async function downloadTelegramAttachment(
  token: string,
  attachment: { fileId: string; fileName: string; byteSize?: number; fileUniqueId?: string; mimeType?: string },
  options: { directory?: string; fetcher?: typeof fetch; storage?: MediaStorage } = {},
): Promise<{ storageKey: string; byteSize: number }> {
  const fetcher = options.fetcher ?? fetch;
  if (attachment.byteSize !== undefined &&
      (!Number.isSafeInteger(attachment.byteSize) || attachment.byteSize < 0 || attachment.byteSize > TELEGRAM_MAX_FILE_BYTES)) {
    throw new Error("Telegram attachment exceeds the configured size limit");
  }
  const infoResponse = await fetcher(`https://api.telegram.org/bot${token}/getFile`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({ file_id: attachment.fileId }),
  });
  const info = await readProviderResponseJson<{ ok?: boolean; result?: { file_path?: string; file_size?: number }; description?: string }>(infoResponse, 64 * 1024);
  if (!infoResponse.ok || info.ok !== true || !info.result?.file_path) {
    throw new Error("Telegram could not provide the attachment file path");
  }
  if (info.result.file_size !== undefined &&
      (!Number.isSafeInteger(info.result.file_size) || info.result.file_size < 0 || info.result.file_size > TELEGRAM_MAX_FILE_BYTES)) {
    throw new Error("Telegram attachment exceeds the supported 20 MB limit");
  }
  const filePath = info.result.file_path;
  // Telegram returns a relative file path, not a URL. Restrict its alphabet so
  // query, fragment, encoded separators, backslashes, and control characters
  // cannot alter the authenticated download URL's meaning.
  if (!/^[A-Za-z0-9._/-]+$/.test(filePath) ||
      filePath.startsWith("/") || filePath.includes("//") ||
      filePath.split("/").some((part) => part === "." || part === "..")) {
    throw new Error("Telegram returned an invalid attachment path");
  }
  const fileResponse = await fetcher(`https://api.telegram.org/file/bot${token}/${filePath}`, {
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!fileResponse.ok) throw new Error("Telegram attachment download failed");
  const declaredLength = Number(fileResponse.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > TELEGRAM_MAX_FILE_BYTES) {
    await fileResponse.body?.cancel();
    throw new Error("Telegram attachment exceeds the supported 20 MB limit");
  }
  if (!fileResponse.body) throw new Error("Telegram attachment response was empty");
  const reader = fileResponse.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > TELEGRAM_MAX_FILE_BYTES) {
        await reader.cancel();
        throw new Error("Telegram attachment exceeds the supported 20 MB limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), totalBytes);
  if (bytes.byteLength === 0) throw new Error("Telegram returned an empty attachment");
  if (info.result.file_size !== undefined && bytes.byteLength !== info.result.file_size) {
    throw new Error("Telegram attachment size is invalid or exceeds the 20 MB limit");
  }
  const storageKey = randomUUID();
  const storage = options.storage ?? createTelegramMediaStorage({ directory: options.directory, fetcher });
  const contentType = attachment.mimeType && isSafeMimeType(attachment.mimeType)
    ? attachment.mimeType
    : "application/octet-stream";
  await storage.put(storageKey, bytes, contentType);
  return { storageKey, byteSize: bytes.byteLength };
}

export function createTelegramMediaRouter(
  prisma: PrismaClient,
  requireAuth: RequestHandler,
  directory = STORAGE_DIR,
  storage: MediaStorage = createTelegramMediaStorage({ directory }),
): Router {
  const router = Router();
  router.get("/attachments/telegram/:attachmentId", requireAuth, async (request, response) => {
    const attachment = await prisma.messageAttachment.findFirst({
      where: {
        id: String(request.params.attachmentId),
        message: { conversation: { account: { tenantId: request.auth!.tenantId, provider: Provider.TELEGRAM } } },
      },
      select: {
        fileName: true, mimeType: true, storageKey: true,
      },
    });
    if (!attachment?.storageKey) {
      response.status(404).json({ error: "Attachment not found" });
      return;
    }
    if (!/^[0-9a-f-]{36}$/i.test(attachment.storageKey)) {
      response.status(404).json({ error: "Attachment not found" });
      return;
    }
    try {
      const bytes = await storage.get(attachment.storageKey);
      response.setHeader("Content-Type", attachment.mimeType && isSafeMimeType(attachment.mimeType) ? attachment.mimeType : "application/octet-stream");
      response.setHeader("Content-Length", String(bytes.byteLength));
      response.setHeader("Content-Disposition", `attachment; filename="${safeFileName(attachment.fileName, "attachment").replace(/["\\\\]/g, "_")}"`);
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Cache-Control", "private, no-store");
      response.send(bytes);
    } catch {
      response.status(404).json({ error: "Attachment file is unavailable" });
    }
  });
  return router;
}

/** Removes a downloaded file when its webhook receipt cannot be committed. */
export async function removeTelegramAttachment(
  storageKey: string,
  directory = STORAGE_DIR,
  storage: MediaStorage = createTelegramMediaStorage({ directory }),
): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(storageKey)) return;
  await storage.delete(storageKey);
}
