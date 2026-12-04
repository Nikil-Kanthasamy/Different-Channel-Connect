import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Router, type RequestHandler } from "express";
import { PrismaClient, Provider } from "@prisma/client";

export const INSTAGRAM_MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const STORAGE_DIR = path.resolve(process.env.INSTAGRAM_MEDIA_DIR || "./var/instagram-media");

export interface InstagramMediaDownload {
  url: string;
  type: string;
  title?: string;
}

export interface StoredInstagramMedia {
  storageKey: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  type: string;
  title?: string;
}

function allowedInstagramMediaUrl(value: string): URL {
  const url = new URL(value);
  const host = url.hostname.toLowerCase();
  const allowed = host === "cdninstagram.com" || host.endsWith(".cdninstagram.com") ||
    host === "fbcdn.net" || host.endsWith(".fbcdn.net") ||
    host === "fbsbx.com" || host.endsWith(".fbsbx.com");
  if (url.protocol !== "https:" || url.username || url.password ||
      (url.port && url.port !== "443") || url.hash || !allowed) {
    throw new Error("Instagram returned an invalid media URL");
  }
  return url;
}

function extensionFor(mimeType: string): string {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() || "";
  const known: Record<string, string> = {
    "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
    "video/mp4": "mp4", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/ogg": "ogg",
    "application/pdf": "pdf",
  };
  return known[normalized] || "bin";
}

export async function downloadInstagramAttachment(
  media: InstagramMediaDownload,
  options: { directory?: string; fetcher?: typeof fetch } = {},
): Promise<StoredInstagramMedia> {
  if (!["image", "video", "audio", "file", "ig_reel", "reel", "story_mention"].includes(media.type)) {
    throw new Error("This Instagram attachment type is not downloadable");
  }
  const url = allowedInstagramMediaUrl(media.url);
  const fetcher = options.fetcher ?? fetch;
  const response = await fetcher(url, { redirect: "error", headers: { Accept: "*/*" } });
  if (!response.ok || !response.body) throw new Error("Instagram media download failed");
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > INSTAGRAM_MAX_MEDIA_BYTES) {
    throw new Error("Instagram attachment exceeds the supported 20 MB limit");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > INSTAGRAM_MAX_MEDIA_BYTES) {
      await reader.cancel();
      throw new Error("Instagram attachment exceeds the supported 20 MB limit");
    }
    chunks.push(value);
  }
  if (totalBytes === 0) throw new Error("Instagram returned an empty attachment");
  const mimeType = (response.headers.get("content-type") || "application/octet-stream").split(";")[0]!.trim().toLowerCase();
  if (!/^(image|video|audio)\/[a-z0-9.+-]+$/.test(mimeType) && mimeType !== "application/pdf" && media.type !== "file") {
    throw new Error("Instagram returned an unsupported media content type");
  }
  const directory = path.resolve(options.directory ?? STORAGE_DIR);
  const storageKey = randomUUID();
  const fileName = "instagram-attachment." + extensionFor(mimeType);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, storageKey), Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), totalBytes), {
    flag: "wx", mode: 0o600,
  });
  return { storageKey, fileName, mimeType, byteSize: totalBytes, type: media.type, ...(media.title ? { title: media.title.slice(0, 1000) } : {}) };
}

export async function removeInstagramAttachment(storageKey: string, directory = STORAGE_DIR): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(storageKey)) return;
  try { await unlink(path.join(path.resolve(directory), storageKey)); }
  catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

export function createInstagramMediaRouter(
  prisma: PrismaClient,
  requireAuth: RequestHandler,
  directory = STORAGE_DIR,
): Router {
  const router = Router();
  router.get("/attachments/instagram/:attachmentId", requireAuth, async (request, response) => {
    const attachment = await prisma.messageAttachment.findFirst({
      where: {
        id: String(request.params.attachmentId),
        message: { conversation: { account: { tenantId: request.auth!.tenantId, provider: Provider.INSTAGRAM } } },
      },
      select: { fileName: true, mimeType: true, storageKey: true },
    });
    if (!attachment?.storageKey || !/^[0-9a-f-]{36}$/i.test(attachment.storageKey)) {
      response.status(404).json({ error: "Attachment not found" });
      return;
    }
    try {
      const bytes = await readFile(path.join(path.resolve(directory), attachment.storageKey));
      response.setHeader("Content-Type", attachment.mimeType || "application/octet-stream");
      response.setHeader("Content-Length", String(bytes.byteLength));
      response.setHeader("Content-Disposition", `attachment; filename="${path.basename(attachment.fileName).replace(/["\\\\]/g, "_")}"`);
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Cache-Control", "private, no-store");
      response.send(bytes);
    } catch {
      response.status(404).json({ error: "Attachment file is unavailable" });
    }
  });
  return router;
}
