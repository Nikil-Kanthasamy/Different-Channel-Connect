
import { isIP } from "node:net";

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

/**
 * Trust only explicitly configured reverse-proxy peers when deriving request.ip.
 * Hostnames and wildcard CIDRs are rejected so this setting cannot silently
 * expand the trust boundary to arbitrary network clients.
 */
export function parseTrustedProxyAddresses(value?: string): string[] | false {
  if (value === undefined || value.trim() === "") return false;

  const proxies = new Set<string>();
  for (const entry of value.split(",")) {
    const candidate = entry.trim();
    if (!candidate) {
      throw new Error("TRUSTED_PROXY_IPS must not contain empty entries");
    }
    const parts = candidate.split("/");
    if (parts.length > 2) {
      throw new Error("TRUSTED_PROXY_IPS must contain IP addresses or CIDR ranges");
    }
    const family = isIP(parts[0]!);
    if (!family) {
      throw new Error("TRUSTED_PROXY_IPS must contain IP addresses or CIDR ranges, not hostnames");
    }
    if (parts.length === 2) {
      const prefix = parts[1]!;
      const maxPrefix = family === 4 ? 32 : 128;
      if (!/^[0-9]+$/.test(prefix) || Number(prefix) < 1 || Number(prefix) > maxPrefix) {
        throw new Error("TRUSTED_PROXY_IPS CIDR prefixes must be between 1 and the address width");
      }
    }
    proxies.add(candidate);
  }
  return [...proxies];
}
