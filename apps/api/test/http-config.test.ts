import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseAllowedOrigins, parseTrustedProxyAddresses } from "../src/security/http-config.js";

describe("parseAllowedOrigins", () => {
  it("trims whitespace, normalizes trailing slashes, and removes duplicates", () => {
    assert.deepEqual(parseAllowedOrigins(" https://app.example.com/ , http://localhost:5173,https://app.example.com "), [
      "https://app.example.com",
      "http://localhost:5173",
    ]);
  });

  it("disables cross-origin access when no origins are configured", () => {
    assert.equal(parseAllowedOrigins(undefined), false);
    assert.equal(parseAllowedOrigins("   "), false);
    assert.throws(() => parseAllowedOrigins(" , , "), /empty entries/);
  });

  it("rejects non-web schemes and URL components outside an origin", () => {
    assert.throws(() => parseAllowedOrigins("file:///tmp"), /HTTP or HTTPS/);
    assert.throws(() => parseAllowedOrigins("https://user:pass@app.example.com"), /without paths/);
    assert.throws(() => parseAllowedOrigins("https://app.example.com/path"), /without paths/);
    assert.throws(() => parseAllowedOrigins("https://app.example.com?"), /without paths/);
    assert.throws(() => parseAllowedOrigins("https://app.example.com#"), /without paths/);
    assert.throws(() => parseAllowedOrigins("https://app.example.com,,https://other.example.com"), /empty entries/);
    assert.throws(() => parseAllowedOrigins("not-a-url"), /comma-separated HTTP or HTTPS origins/);
  });
});

describe("parseTrustedProxyAddresses", () => {
  it("disables proxy trust unless explicit addresses are configured", () => {
    assert.equal(parseTrustedProxyAddresses(undefined), false);
    assert.equal(parseTrustedProxyAddresses("   "), false);
  });

  it("trims and deduplicates explicit IPv4 and IPv6 proxy addresses and CIDRs", () => {
    assert.deepEqual(parseTrustedProxyAddresses(" 10.0.0.10,10.0.0.0/24, 2001:db8::10,2001:db8::/64,10.0.0.10 "), [
      "10.0.0.10",
      "10.0.0.0/24",
      "2001:db8::10",
      "2001:db8::/64",
    ]);
  });

  it("rejects hostnames, malformed addresses, empty entries, and wildcard CIDRs", () => {
    for (const value of [
      "proxy.internal",
      "not-an-ip",
      "10.0.0.1/33",
      "2001:db8::1/129",
      "10.0.0.1/0",
      "::/0",
      "10.0.0.1,,10.0.0.2",
      "10.0.0.1/24/3",
    ]) {
      assert.throws(() => parseTrustedProxyAddresses(value), /TRUSTED_PROXY_IPS/);
    }
  });
});
