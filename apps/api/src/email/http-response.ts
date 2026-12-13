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
  try { return (body ? JSON.parse(body) : {}) as T; }
  catch { throw new Error("Provider returned an invalid JSON response"); }
}
