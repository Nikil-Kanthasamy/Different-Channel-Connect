import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseAllowedOrigins } from "../src/security/http-config.js";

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
