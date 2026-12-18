/** Read a bounded provider error body without buffering an arbitrarily large response. */
export async function readProviderErrorDetail(response: Response, maxBytes = 500): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      if (chunk.byteLength) {
        chunks.push(chunk);
        total += chunk.byteLength;
      }
      if (value.byteLength > remaining) {
        await reader.cancel();
        break;
      }
    }
    if (total === maxBytes) await reader.cancel();
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
}

/** Read a provider response with a hard byte limit; cancel the stream when it exceeds the limit. */
export async function readProviderResponseBody(response: Response, maxBytes: number): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("Provider response byte limit must be a positive safe integer");
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > maxBytes - total) {
        await reader.cancel();
        throw new Error("Provider response exceeded the configured size limit");
      }
      if (value.byteLength) { chunks.push(value); total += value.byteLength; }
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
}

/** Parse JSON only after enforcing a response byte limit. */
export async function readProviderResponseJson<T>(response: Response, maxBytes: number): Promise<T> {
  const body = await readProviderResponseBody(response, maxBytes);
  try { return JSON.parse(body) as T; }
  catch { throw new Error("Provider returned an invalid JSON response"); }
}


/** Carries a provider's throttling window into the durable sync retry scheduler. */
export class ProviderRateLimitError extends Error {
  readonly retryAfterMs?: number;
  readonly status: 429 | 403;

  constructor(provider: string, retryAfter: string | null, detail: string, now = Date.now(), status: 429 | 403 = 429) {
    super(provider + " " + status + ": " + detail.slice(0, 500));
    this.name = "ProviderRateLimitError";
    this.status = status;
    this.retryAfterMs = parseRetryAfterMs(retryAfter, now);
  }
}

/** Parses both delta-seconds and HTTP-date Retry-After values. */
export function parseRetryAfterMs(value: string | null, now = Date.now()): number | undefined {
  const maxDateMs = 8.64e15;
  if (value === null || !Number.isFinite(now) || now < -maxDateMs || now > maxDateMs) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const maxDelayMs = maxDateMs - now;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
    if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
    const milliseconds = Number(trimmed) * 1000;
    return Number.isFinite(milliseconds) ? Math.min(milliseconds, maxDelayMs) : undefined;
  }
  const timestamp = Date.parse(trimmed);
  return Number.isFinite(timestamp) ? Math.min(Math.max(0, timestamp - now), maxDelayMs) : undefined;
}
