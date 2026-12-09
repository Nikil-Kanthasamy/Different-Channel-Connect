import { randomUUID } from "node:crypto";
import path from "node:path";
import { Router, type RequestHandler } from "express";
import { PrismaClient, Provider } from "@prisma/client";
import { runWithRedisLease, type RedisLeaseClient } from "../email/distributed-lease.js";
import { createInstagramMediaStorage } from "./media-storage.js";

export const INSTAGRAM_MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const STORAGE_DIR = path.resolve(process.env.INSTAGRAM_MEDIA_DIR || "./var/instagram-media");

function safeFileName(value: string | undefined, fallback: string): string {
  const cleaned = path.basename(value || fallback).replace(/[^\p{L}\p{N}._ -]/gu, "_").trim();
  return cleaned && cleaned !== "." ? cleaned.slice(0, 180) : fallback;
}

function isSafeMimeType(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9!#function isSafeMimeType(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/.test(value);
}^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#function isSafeMimeType(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/.test(value);
}^_.+-]*$/.test(value);
}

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
  const response = await fetcher(url, {
    redirect: "error",
    headers: { Accept: "*/*" },
    signal: AbortSignal.timeout(30_000),
  });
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
  const storageKey = randomUUID();
  const fileName = "instagram-attachment." + extensionFor(mimeType);
  const storage = createInstagramMediaStorage({ directory: options.directory, fetcher });
  await storage.put(storageKey, Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), totalBytes), mimeType);
  return { storageKey, fileName, mimeType, byteSize: totalBytes, type: media.type, ...(media.title ? { title: media.title.slice(0, 1000) } : {}) };
}

export async function removeInstagramAttachment(storageKey: string, directory = STORAGE_DIR): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(storageKey)) return;
  await createInstagramMediaStorage({ directory }).delete(storageKey);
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
      const bytes = await createInstagramMediaStorage({ directory }).get(attachment.storageKey);
      response.setHeader("Content-Type", attachment.mimeType && isSafeMimeType(attachment.mimeType) ? attachment.mimeType : "application/octet-stream");
      response.setHeader("Content-Length", String(bytes.byteLength));
      response.setHeader("Content-Disposition", `attachment; filename="${safeFileName(attachment.fileName, "attachment")}"`);
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Cache-Control", "private, no-store");
      response.send(bytes);
    } catch {
      response.status(404).json({ error: "Attachment file is unavailable" });
    }
  });
  return router;
}


export interface InstagramMediaRetentionOptions {
  retentionDays?: number;
  batchSize?: number;
  directory?: string;
}

/** Deletes expired stored media objects but preserves message and attachment metadata. */
export async function purgeExpiredInstagramMedia(
  prisma: PrismaClient,
  options: InstagramMediaRetentionOptions = {},
): Promise<{ examined: number; deleted: number; failed: number }> {
  const configuredDays = options.retentionDays ??
    (process.env.INSTAGRAM_MEDIA_RETENTION_DAYS === undefined ? 30 : (
      /^[0-9]+$/.test(process.env.INSTAGRAM_MEDIA_RETENTION_DAYS)
        ? Number(process.env.INSTAGRAM_MEDIA_RETENTION_DAYS)
        : Number.NaN
    ));
  if (!Number.isSafeInteger(configuredDays) || configuredDays < 1 || configuredDays > 3650) {
    throw new Error("Instagram media retention days must be a positive integer from 1 to 3650");
  }
  const retentionDays = configuredDays;
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const attachments = await prisma.messageAttachment.findMany({
    where: {
      storageKey: { not: null },
      createdAt: { lt: cutoff },
      message: { conversation: { account: { provider: Provider.INSTAGRAM } } },
    },
    orderBy: { createdAt: "asc" },
    take: Math.min(Math.max(options.batchSize ?? 100, 1), 500),
    select: { id: true, storageKey: true },
  });
  let deleted = 0;
  let failed = 0;
  for (const attachment of attachments) {
    if (!attachment.storageKey) continue;
    try {
      await removeInstagramAttachment(attachment.storageKey, options.directory ?? STORAGE_DIR);
      await prisma.messageAttachment.updateMany({
        where: { id: attachment.id, storageKey: attachment.storageKey },
        data: { storageKey: null },
      });
      deleted += 1;
    } catch (error) {
      failed += 1;
      console.warn("Could not purge expired Instagram media", attachment.id, error);
    }
  }
  return { examined: attachments.length, deleted, failed };
}

export function startInstagramMediaRetentionWorker(
  prisma: PrismaClient,
  options: InstagramMediaRetentionOptions & { leaseClient?: RedisLeaseClient; pollIntervalMs?: number } = {},
): () => Promise<void> {
  const interval = Math.max(options.pollIntervalMs ?? 6 * 60 * 60 * 1000, 60_000);
  let stopped = false;
  let polling = false;
  let resolveIdle: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const poll = async () => {
    if (stopped) return;
    polling = true;
    try {
      const purge = async () => {
        const result = await purgeExpiredInstagramMedia(prisma, options);
        if (result.examined) console.info("Instagram media retention batch", result);
      };
      if (options.leaseClient) await runWithRedisLease(options.leaseClient, "media-retention:instagram", purge);
      else await purge();
    } catch (error) {
      console.error("Instagram media retention worker failed", error);
    } finally {
      polling = false;
      resolveIdle?.();
      resolveIdle = undefined;
      if (!stopped) { timer = setTimeout(() => void poll(), interval); timer.unref?.(); }
    }
  };
  void poll();
  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    if (polling) await new Promise<void>((resolve) => { resolveIdle = resolve; });
  };
}
