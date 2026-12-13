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
