export function parseAllowedOrigins(value?: string): string[] | false {
  if (value === undefined || value.trim() === "") return false;

  const origins = new Set<string>();
  for (const entry of value.split(",")) {
    const candidate = entry.trim();
    if (!candidate) {
      throw new Error("WEB_ORIGIN must not contain empty entries");
    }
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      throw new Error("WEB_ORIGIN must contain comma-separated HTTP or HTTPS origins");
    }
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash ||
      candidate.includes("?") ||
      candidate.includes("#")
    ) {
      throw new Error("WEB_ORIGIN entries must be HTTP or HTTPS origins without paths, credentials, queries, or fragments");
    }
    origins.add(parsed.origin);
  }
  return origins.size > 0 ? [...origins] : false;
}
