import { randomUUID } from "node:crypto";
import path from "node:path";
import { readProviderResponseJson } from "../email/http-response.js";
import { Router, type RequestHandler } from "express";
import { PrismaClient, Provider } from "@prisma/client";
import { createWhatsAppMediaStorage, type MediaStorage } from "./media-storage.js";

export const WHATSAPP_MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const STORAGE_DIR = path.resolve(process.env.WHATSAPP_MEDIA_DIR || "./var/whatsapp-media");

function isSafeMimeType(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/.test(value);
}

export interface WhatsAppMediaDescriptor {
  mediaId: string;
  fileName: string;
  mimeType?: string;
  byteSize?: number;
  caption?: string;
}

function safeFileName(value: string | undefined, fallback: string): string {
  const cleaned = path.basename(value || fallback).replace(/[^\p{L}\p{N}._ -]/gu, "_").trim();
  return cleaned && cleaned !== "." ? cleaned.slice(0, 180) : fallback;
}

function fallbackName(mimeType?: string): string {
  const subtype = mimeType?.split("/")[1]?.split(";")[0]?.toLowerCase();
  const extension = subtype === "jpeg" ? "jpg" : subtype && /^[a-z0-9.+-]{1,12}$/.test(subtype) ? subtype : "bin";
  return "whatsapp-attachment." + extension;
}

function allowedMediaUrl(value: string): URL {
  const url = new URL(value);
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") ||
      !(host === "fbcdn.net" || host.endsWith(".fbcdn.net") ||
        host === "fbsbx.com" || host.endsWith(".fbsbx.com"))) {
    throw new Error("Meta returned an invalid media download URL");
  }
  return url;
}

/** Downloads media through Meta's authenticated media endpoint and stores it under an opaque key. */
export async function downloadWhatsAppAttachment(
  accessToken: string,
  media: WhatsAppMediaDescriptor,
  options: { directory?: string; fetcher?: typeof fetch; storage?: MediaStorage } = {},
): Promise<{ storageKey: string; byteSize: number; fileName: string; mimeType?: string }> {
  if (!accessToken.trim() || !media.mediaId.trim()) throw new Error("WhatsApp media ID and access token are required");
  if (media.byteSize !== undefined &&
      (!Number.isSafeInteger(media.byteSize) || media.byteSize < 0 || media.byteSize > WHATSAPP_MAX_MEDIA_BYTES)) {
    throw new Error("WhatsApp attachment exceeds the supported 20 MB limit");
  }
  const fetcher = options.fetcher ?? fetch;
  const version = process.env.WHATSAPP_GRAPH_API_VERSION || "";
  if (!/^v\d+\.\d+$/.test(version)) throw new Error("WHATSAPP_GRAPH_API_VERSION must be configured");
  const metadataResponse = await fetcher(`https://graph.facebook.com/${version}/${encodeURIComponent(media.mediaId)}`, {
    headers: { Authorization: "Bearer " + accessToken },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const metadata = await readProviderResponseJson<{ url?: string; mime_type?: string; file_size?: number; error?: { message?: string } }>(metadataResponse, 64 * 1024);
  if (!metadataResponse.ok || !metadata.url) {
    throw new Error("WhatsApp media metadata request failed: " + (metadata.error?.message ?? metadataResponse.status));
  }
  if (metadata.file_size !== undefined &&
      (!Number.isSafeInteger(metadata.file_size) || metadata.file_size < 0 || metadata.file_size > WHATSAPP_MAX_MEDIA_BYTES)) {
    throw new Error("WhatsApp attachment exceeds the supported 20 MB limit");
  }
  const downloadUrl = allowedMediaUrl(metadata.url);
  const fileResponse = await fetcher(downloadUrl, {
    headers: { Authorization: "Bearer " + accessToken },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!fileResponse.ok || !fileResponse.body) throw new Error("WhatsApp media download failed");
  const declaredLength = Number(fileResponse.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > WHATSAPP_MAX_MEDIA_BYTES) {
    await fileResponse.body?.cancel();
    throw new Error("WhatsApp attachment exceeds the supported 20 MB limit");
  }
  const reader = fileResponse.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > WHATSAPP_MAX_MEDIA_BYTES) {
        await reader.cancel();
        throw new Error("WhatsApp attachment exceeds the supported 20 MB limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (totalBytes === 0) throw new Error("WhatsApp returned an empty attachment");
  if (metadata.file_size !== undefined && totalBytes !== metadata.file_size) {
    throw new Error("WhatsApp media size does not match Meta's metadata");
  }
  const storageKey = randomUUID();
  const mimeType = metadata.mime_type ?? media.mimeType;
  if (mimeType !== undefined && !isSafeMimeType(mimeType)) {
    throw new Error("Meta returned an invalid media content type");
  }
  const fileName = safeFileName(media.fileName, fallbackName(mimeType));
  const storage = options.storage ?? createWhatsAppMediaStorage({ directory: options.directory, fetcher });
  await storage.put(
    storageKey,
    Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), totalBytes),
    mimeType ?? "application/octet-stream",
  );
  return { storageKey, byteSize: totalBytes, fileName, mimeType };
}

export async function readWhatsAppAttachment(
  storageKey: string,
  directory = STORAGE_DIR,
  storage: MediaStorage = createWhatsAppMediaStorage({ directory }),
): Promise<Buffer> {
  if (!/^[0-9a-f-]{36}$/i.test(storageKey)) throw new Error("Invalid WhatsApp attachment storage key");
  return storage.get(storageKey);
}

export async function removeWhatsAppAttachment(
  storageKey: string,
  directory = STORAGE_DIR,
  storage: MediaStorage = createWhatsAppMediaStorage({ directory }),
): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(storageKey)) return;
  await storage.delete(storageKey);
}

/** Serves stored media only to an authenticated user in the owning tenant. */
export function createWhatsAppMediaRouter(
  prisma: PrismaClient,
  requireAuth: RequestHandler,
  directory = STORAGE_DIR,
  storage: MediaStorage = createWhatsAppMediaStorage({ directory }),
): Router {
  const router = Router();
  router.get("/attachments/whatsapp/:attachmentId", requireAuth, async (request, response) => {
    const attachment = await prisma.messageAttachment.findFirst({
      where: {
        id: String(request.params.attachmentId),
        message: { conversation: { account: { tenantId: request.auth!.tenantId, provider: Provider.WHATSAPP } } },
      },
      select: { fileName: true, mimeType: true, storageKey: true },
    });
    if (!attachment?.storageKey || !/^[0-9a-f-]{36}$/i.test(attachment.storageKey)) {
      response.status(404).json({ error: "Attachment not found" });
      return;
    }
    try {
      const bytes = await readWhatsAppAttachment(attachment.storageKey, directory, storage);
      const fileName = safeFileName(attachment.fileName, "attachment").replace(/["\\\\]/g, "_");
      response.setHeader("Content-Type", attachment.mimeType && isSafeMimeType(attachment.mimeType) ? attachment.mimeType : "application/octet-stream");
      response.setHeader("Content-Length", String(bytes.byteLength));
      response.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Cache-Control", "private, no-store");
      response.send(bytes);
    } catch {
      response.status(404).json({ error: "Attachment file is unavailable" });
    }
  });
  return router;
}
