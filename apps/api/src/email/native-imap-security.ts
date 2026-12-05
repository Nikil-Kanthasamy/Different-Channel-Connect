import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export function isPrivateMailAddress(address: string): boolean {
  if (address.includes(":")) {
    const value = address.toLowerCase();
    if (value.startsWith("::ffff:")) {
      const mapped = value.slice("::ffff:".length);
      if (mapped.includes(".")) return isPrivateMailAddress(mapped);
      return true;
    }
    return value === "::1" || value === "::" || value.startsWith("fc") ||
      value.startsWith("fd") || value.startsWith("ff") || value.startsWith("2001:db8:") ||
      value.startsWith("2001:10:") || /^fe[89ab]/.test(value);
  }
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b, c] = parts;
  return a === 0 || a === 10 || a === 127 || a! >= 224 ||
    (a === 100 && b! >= 64 && b! <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && (b === 0 || b === 168)) ||
    (a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) ||
    (a === 203 && b === 0 && c === 113);
}

function assertPublicHostname(host: string): void {
  if (isIP(host)) throw new Error("Mail server host must be a public DNS hostname, not an IP address");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Private mail server hostnames are not allowed");
  }
}

export function selectPublicMailTarget(
  host: string,
  addresses: Array<{ address: string; family: number }>,
): { address: string; family: 4 | 6 } {
  assertPublicHostname(host);
  if (!addresses.length || addresses.some((item) => isPrivateMailAddress(item.address))) {
    throw new Error("Mail server host must resolve only to public IP addresses");
  }
  const selected = addresses.find((item) => item.family === 4) ?? addresses[0]!;
  return { address: selected.address, family: selected.family as 4 | 6 };
}

export async function resolvePublicMailHost(host: string): Promise<{ address: string; family: 4 | 6 }> {
  assertPublicHostname(host);
  return selectPublicMailTarget(host, await lookup(host, { all: true, verbatim: true }));
}
