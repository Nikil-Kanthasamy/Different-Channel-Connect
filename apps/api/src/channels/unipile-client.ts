import { ProviderRateLimitError, readProviderResponseBody } from "../email/http-response.js";

const UNIPILE_RESPONSE_LIMIT = 10 * 1024 * 1024;

export function unipileOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const dsn = env.UNIPILE_DSN?.trim();
  if (!dsn) throw new Error("UNIPILE_DSN is required");
  const candidate = dsn.startsWith("https://") ? dsn : "https://" + dsn;
  const url = new URL(candidate);
  if (url.protocol !== "https:") throw new Error("Unipile must use HTTPS");
  return url.origin;
}

export function unipileApiKey(env: NodeJS.ProcessEnv = process.env): string {
  const key = env.UNIPILE_ACCESS_TOKEN?.trim();
  if (!key) throw new Error("UNIPILE_ACCESS_TOKEN is required");
  return key;
}

export async function unipileRequest<T>(
  path: string,
  init: RequestInit = {},
  fetcher: typeof fetch = fetch,
): Promise<T> {
  const timeoutSignal = AbortSignal.timeout(30_000);
  const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
  const response = await fetcher(unipileOrigin() + path, {
    ...init,
    redirect: "error",
    signal,
    headers: {
      "X-API-KEY": unipileApiKey(),
      Accept: "application/json",
      ...(init.body && !(typeof FormData !== "undefined" && init.body instanceof FormData)
        ? { "Content-Type": "application/json" }
        : {}),
      ...init.headers,
    },
  });
  const text = await readProviderResponseBody(response, response.ok ? UNIPILE_RESPONSE_LIMIT : 16 * 1024);
  const data = text ? JSON.parse(text) as unknown : undefined;
  if (!response.ok) {
    const detail = typeof data === "object" && data !== null && "message" in data
      ? String(data.message)
      : text.slice(0, 500);
    if (response.status === 429) throw new ProviderRateLimitError("Unipile", response.headers.get("retry-after"), detail);
    throw new Error("Unipile API " + response.status + ": " + detail);
  }
  return data as T;
}
