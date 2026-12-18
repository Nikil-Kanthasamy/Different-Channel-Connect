import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

function parseIpv6Hextets(address: string): number[] | undefined {
  const value = address.toLowerCase();
  // Embedded IPv4 forms other than the explicitly handled dotted mapped form
  // are rejected conservatively; they can encode non-public IPv4 destinations.
  if (value.includes(".")) return undefined;
  const halves = value.split("::");
  if (halves.length > 2) return undefined;
  const parseSide = (side: string): number[] | undefined => {
    if (!side) return [];
    const values = side.split(":");
    if (values.some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return undefined;
    return values.map((part) => Number.parseInt(part, 16));
  };
  const left = parseSide(halves[0]!);
  const right = parseSide(halves[1] ?? "");
  if (!left || !right) return undefined;
  if (halves.length === 1) return left.length === 8 ? left : undefined;
  const zeroCount = 8 - left.length - right.length;
  if (zeroCount < 1) return undefined;
  return [...left, ...Array.from({ length: zeroCount }, () => 0), ...right];
}

export function isPrivateMailAddress(address: string): boolean {
  if (address.includes(":")) {
    const value = address.toLowerCase();
    if (value.startsWith("::ffff:")) {
      const mapped = value.slice("::ffff:".length);
      if (mapped.includes(".")) return isPrivateMailAddress(mapped);
      return true;
    }
    const parts = parseIpv6Hextets(value);
    if (!parts) return true;
    const [first, second] = parts;
    // Only global-unicast space (2000::/3) is eligible for outbound mail.
    if (first! < 0x2000 || first! > 0x3fff) return true;
    // Exclude protocol assignments, benchmarking, documentation, 6to4, and
    // documentation-only 3fff::/20 space even though they sit in global space.
    if (
      first === 0x2001 && (second! <= 0x01ff || second === 0x0db8) ||
      first === 0x2002 ||
      first === 0x3fff && second! <= 0x0fff
    ) return true;
    return false;
  }
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b, c] = parts;
  return a === 0 || a === 10 || a === 127 || a! >= 224 ||
    (a === 100 && b! >= 64 && b! <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && (b === 0 || b === 2 && c === 0 || b === 168 || b === 88 && c === 99 || b === 31 && c === 196 || b === 52 && c === 193 || b === 175 && c === 48)) ||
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
  if (!addresses.length || addresses.some((item) =>
    (item.family !== 4 && item.family !== 6) ||
    isIP(item.address) !== item.family ||
    isPrivateMailAddress(item.address)
  )) {
    throw new Error("Mail server host must resolve only to public IP addresses");
  }
  const selected = addresses.find((item) => item.family === 4) ?? addresses[0]!;
  return { address: selected.address, family: selected.family as 4 | 6 };
}

export async function resolvePublicMailHost(host: string): Promise<{ address: string; family: 4 | 6 }> {
  assertPublicHostname(host);
  return selectPublicMailTarget(host, await lookup(host, { all: true, verbatim: true }));
}
