import { createHash, createHmac } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export interface MediaStorage {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
function hmac(key: Uint8Array | string, value: string): Buffer {
  return createHmac("sha256", key).update(value).digest();
}
function safeKey(key: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(key)) throw new Error("Invalid media storage key");
  return key;
}

/** Minimal AWS Signature V4 S3 client; works with AWS S3 and compatible object stores. */
export class S3CompatibleMediaStorage implements MediaStorage {
  private readonly endpoint: URL;
  private readonly bucket: string;
  private readonly region: string;
  private readonly accessKey: string;
  private readonly secretKey: string;
  private readonly fetcher: typeof fetch;
  private readonly requestTimeoutMs: number;

  constructor(options: { endpoint: string; bucket: string; region: string; accessKey: string; secretKey: string; fetcher?: typeof fetch; requestTimeoutMs?: number }) {
    this.endpoint = new URL(options.endpoint);
    if (this.endpoint.protocol !== "https:" || this.endpoint.username || this.endpoint.password || this.endpoint.search || this.endpoint.hash) {
      throw new Error("Media S3 endpoint must be a clean HTTPS URL");
    }
    if (!options.bucket || !/^[a-zA-Z0-9.-]{3,63}$/.test(options.bucket)) throw new Error("Invalid media S3 bucket");
    if (!options.accessKey || !options.secretKey || !options.region) throw new Error("Media S3 credentials and region are required");
    this.bucket = options.bucket;
    this.region = options.region;
    this.accessKey = options.accessKey;
    this.secretKey = options.secretKey;
    this.fetcher = options.fetcher ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    if (!Number.isSafeInteger(this.requestTimeoutMs) || this.requestTimeoutMs < 1) {
      throw new Error("Media object storage request timeout must be a positive integer");
    }
  }

  private async request(method: "PUT" | "GET" | "DELETE", key: string, body?: Uint8Array, contentType = "application/octet-stream"): Promise<Response> {
    const objectKey = safeKey(key);
    const url = new URL(this.endpoint.toString());
    const prefix = url.pathname.replace(/\/$/, "");
    url.pathname = prefix + "/" + encodeURIComponent(this.bucket) + "/" + encodeURIComponent(objectKey);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const date = amzDate.slice(0, 8);
    const payloadHash = sha256(body ?? "");
    const headers: Record<string, string> = {
      host: url.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    if (method === "PUT") headers["content-type"] = contentType;
    const signedHeaders = Object.keys(headers).sort().join(";");
    const canonicalHeaders = Object.keys(headers).sort().map((name) => name + ":" + headers[name]!.trim() + "\n").join("");
    const canonicalRequest = [method, url.pathname, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
    const scope = date + "/" + this.region + "/s3/aws4_request";
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalRequest)].join("\n");
    const kDate = hmac("AWS4" + this.secretKey, date);
    const kRegion = hmac(kDate, this.region);
    const kService = hmac(kRegion, "s3");
    const kSigning = hmac(kService, "aws4_request");
    const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
    headers.authorization = "AWS4-HMAC-SHA256 Credential=" + this.accessKey + "/" + scope + ", SignedHeaders=" + signedHeaders + ", Signature=" + signature;
    const response = await this.fetcher(url, {
      method,
      headers,
      ...(body ? { body: Buffer.from(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!response.ok && !(method === "DELETE" && response.status === 404)) {
      await response.body?.cancel();
      throw new Error("Object storage " + method + " failed with HTTP " + response.status);
    }
    return response;
  }

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    // MIME types are supplied by upstream media metadata. Keep them to a
    // strict type/subtype token so untrusted values cannot inject headers.
    const mimeTypePattern = new RegExp("^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$");
    if (!mimeTypePattern.test(contentType)) throw new Error("Invalid media content type");
    await this.request("PUT", key, bytes, contentType);
  }
  async get(key: string): Promise<Buffer> {
    const response = await this.request("GET", key);
    const maxBytes = 20 * 1024 * 1024;
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body?.cancel();
      throw new Error("Stored media exceeds the supported 20 MB limit");
    }
    if (!response.body) return Buffer.alloc(0);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel();
          throw new Error("Stored media exceeds the supported 20 MB limit");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), totalBytes);
  }
  async delete(key: string): Promise<void> {
    await this.request("DELETE", key);
  }
}

export type MediaStorageProvider = "instagram" | "whatsapp" | "telegram";

export function createProviderMediaStorage(
  provider: MediaStorageProvider,
  options: { directory?: string; fetcher?: typeof fetch; mode?: "local" | "s3" } = {},
): MediaStorage {
  const prefix = provider.toUpperCase();
  const mode = (options.mode || process.env[`${prefix}_MEDIA_STORAGE`] || "local").toLowerCase();
  if (mode === "s3") {
    const endpoint = process.env[`${prefix}_MEDIA_S3_ENDPOINT`] || "";
    const bucket = process.env[`${prefix}_MEDIA_S3_BUCKET`] || "";
    const region = process.env[`${prefix}_MEDIA_S3_REGION`] || "us-east-1";
    const accessKey = process.env[`${prefix}_MEDIA_S3_ACCESS_KEY`] || "";
    const secretKey = process.env[`${prefix}_MEDIA_S3_SECRET_KEY`] || "";
    return new S3CompatibleMediaStorage({ endpoint, bucket, region, accessKey, secretKey, fetcher: options.fetcher });
  }
  if (mode !== "local") throw new Error(`${prefix}_MEDIA_STORAGE must be local or s3`);
  const directory = path.resolve(options.directory || process.env[`${prefix}_MEDIA_DIR`] || `./var/${provider}-media`);
  return {
    async put(key, bytes) {
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, safeKey(key)), Buffer.from(bytes), { flag: "wx", mode: 0o600 });
    },
    async get(key) {
      return readFile(path.join(directory, safeKey(key)));
    },
    async delete(key) {
      try { await unlink(path.join(directory, safeKey(key))); }
      catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return;
        throw error;
      }
    },
  };
}

export type MediaCopyResult = "copied" | "already_present" | "would_copy";

/** Copies one opaque object without overwriting conflicting destination content. */
export async function copyMediaObject(
  source: MediaStorage,
  destination: MediaStorage,
  key: string,
  contentType: string,
  execute = false,
): Promise<MediaCopyResult> {
  safeKey(key);
  const sourceBytes = await source.get(key);
  let destinationBytes: Buffer | undefined;
  try {
    destinationBytes = await destination.get(key);
  } catch (error) {
    const missing = typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
    const notFound = error instanceof Error && /HTTP 404/.test(error.message);
    if (!missing && !notFound) throw error;
  }
  if (destinationBytes) {
    if (sha256(destinationBytes) !== sha256(sourceBytes)) {
      throw new Error("Destination media object exists with different content; refusing to overwrite");
    }
    return "already_present";
  }
  if (!execute) return "would_copy";
  await destination.put(key, sourceBytes, contentType);
  const verified = await destination.get(key);
  if (sha256(verified) !== sha256(sourceBytes)) {
    throw new Error("Destination media object failed post-copy verification");
  }
  return "copied";
}

export function createInstagramMediaStorage(options: { directory?: string; fetcher?: typeof fetch; mode?: "local" | "s3" } = {}): MediaStorage {
  return createProviderMediaStorage("instagram", options);
}
export function createWhatsAppMediaStorage(options: { directory?: string; fetcher?: typeof fetch; mode?: "local" | "s3" } = {}): MediaStorage {
  return createProviderMediaStorage("whatsapp", options);
}
export function createTelegramMediaStorage(options: { directory?: string; fetcher?: typeof fetch; mode?: "local" | "s3" } = {}): MediaStorage {
  return createProviderMediaStorage("telegram", options);
}
