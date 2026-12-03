import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Router, type RequestHandler } from "express";
import { PrismaClient, Provider } from "@prisma/client";
import { decodeEncryptionKey, decryptSecret } from "../security/token-crypto.js";

export const TELEGRAM_MAX_FILE_BYTES = 20 * 1024 * 1024;

export type TelegramFileDescriptor = {
  fileId: string;
  fileUniqueId: string;
  fileName: string;
  mimeType?: string;
  byteSize?: number;
};

function tokenFromCipher(cipher: Uint8Array | null): string {
  if (!cipher) throw new Error("Telegram bot token is not configured");
  return decryptSecret(JSON.parse(Buffer.from(cipher).toString("utf8")), decodeEncryptionKey());
}

export function extractTelegramFile(message: unknown): TelegramFileDescriptor | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const m = message as Record<string, unknown>;
  const candidate = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
  const photos = Array.isArray(m.photo) ? m.photo : [];
  const photo = photos.map(candidate).filter((x): x is Record<string, unknown> => Boolean(x))
    .sort((a, b) => Number(b.file_size ?? 0) - Number(a.file_size ?? 0))[0];
  const item = photo ?? candidate(m.document) ?? candidate(m.video) ?? candidate(m.audio) ??
    candidate(m.voice) ?? candidate(m.animation) ?? candidate(m.sticker);
  if (!item || typeof item.file_id !== "string" || typeof item.file_unique_id !== "string") return undefined;
  const fileId = item.file_id;
  const fileUniqueId = item.file_unique_id;
  const mimeType = typeof item.mime_type === "string" ? item.mime_type : undefined;
  const fileName = typeof item.file_name === "string" ? item.file_name :
    photo ? "photo.jpg" : typeof item.file_name === "string" ? item.file_name :
    typeof item.emoji === "string" ? "sticker.webp" : "telegram-attachment";
  const byteSize = Number.isSafeInteger(item.file_size) && Number(item.file_size) >= 0 ? Number(item.file_size) : undefined;
  return { fileId, fileUniqueId, fileName, mimeType, byteSize };
}

async function readBounded(response: Response, maxBytes: number): Promise<Buffer> {
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > maxBytes) throw new Error("Telegram attachment exceeds the configured size limit");
  if (!response.body) throw new Error("Telegram file response was empty");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error("Telegram attachment exceeds the configured size limit");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total);
}

export async function downloadTelegramAttachment(
  token: string,
  descriptor: TelegramFileDescriptor,
  options: { directory?: string; maxBytes?: number; fetcher?: typeof fetch } = {},
): Promise<{ storageKey: string; byteSize: number }> {
  const maxBytes = Math.min(Math.max(options.maxBytes ?? TELEGRAM_MAX_FILE_BYTES, 1), TELEGRAM_MAX_FILE_BYTES);
  if (descriptor.byteSize !== undefined && descriptor.byteSize > maxBytes) {
    throw new Error("Telegram attachment exceeds the configured size limit");
  }
  const fetcher = options.fetcher ?? fetch;
  const metadataResponse = await fetcher(`https://api.telegram.org/bot${token}/getFile`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ file_id: descriptor.fileId }),
  });
  const metadataText = await metadataResponse.text();
  const metadata = metadataText ? JSON.parse(metadataText) as {
    ok?: boolean; result?: { file_path?: string; file_size?: number }; description?: string;
  } : {};
  if (!metadataResponse.ok || metadata.ok !== true || !metadata.result?.file_path) {
    throw new Error(`Telegram getFile failed: ${metadata.description ?? metadataResponse.statusText}`);
  }
  if (metadata.result.file_size !== undefined && metadata.result.file_size > maxBytes) {
    throw new Error("Telegram attachment exceeds the configured size limit");
  }
  const filePath = metadata.result.file_path;
  if (filePath.startsWith("/") || filePath.split("/").some((part) => part === "..")) {
    throw new Error("Telegram returned an invalid file path");
  }
  const fileResponse = await fetcher(`https://api.telegram.org/file/bot${token}/${filePath.split("/").map(encodeURIComponent).join("/")}`);
  if (!fileResponse.ok) throw new Error(`Telegram file download failed: ${fileResponse.status}`);
  const data = await readBounded(fileResponse, maxBytes);
  const digest = createHash("sha256").update(descriptor.fileUniqueId).digest("hex");
  const extension = path.extname(descriptor.fileName).toLowerCase().replace(/[^.a-z0-9]/g, "").slice(0, 12);
  const storageKey = digest + extension;
  const directory = path.resolve(options.directory ?? process.env.TELEGRAM_MEDIA_DIR ?? "./data/telegram-media");
  await mkdir(directory, { recursive: true });
  try {
    await writeFile(path.join(directory, storageKey), data, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!(typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST")) throw error;
  }
  return { storageKey, byteSize: data.byteLength };
}

export function createTelegramMediaRouter(
  prisma: PrismaClient,
  requireAuth: RequestHandler,
): Router {
  const router = Router();
  router.get("/attachments/telegram/:attachmentId", requireAuth, async (request, response) => {
    const attachment = await prisma.messageAttachment.findFirst({
      where: {
        id: String(request.params.attachmentId),
        message: { conversation: { account: { tenantId: request.auth!.tenantId, provider: Provider.TELEGRAM } } },
      },
      select: { fileName: true, mimeType: true, storageKey: true },
    });
    if (!attachment?.storageKey) { response.status(404).json({ error: "Attachment not found" }); return; }
    const directory = path.resolve(process.env.TELEGRAM_MEDIA_DIR ?? "./data/telegram-media");
    const filePath = path.resolve(directory, attachment.storageKey);
    if (!filePath.startsWith(directory + path.sep)) { response.status(400).json({ error: "Invalid attachment path" }); return; }
    try {
      const data = await readFile(filePath);
      const fileName = attachment.fileName.replace(/[\r\n"\\]/g, "_").slice(0, 180) || "attachment";
      response.setHeader("Content-Type", attachment.mimeType ?? "application/octet-stream");
      response.setHeader("Content-Length", String(data.byteLength));
      response.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.send(data);
    } catch {
      response.status(404).json({ error: "Attachment file is not available on this server" });
    }
  });
  return router;
}
