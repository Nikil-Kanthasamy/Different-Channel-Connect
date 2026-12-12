import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolvePublicMailHost, isPrivateMailAddress, selectPublicMailTarget } from "../src/email/native-imap-security.js";

describe("native IMAP/SMTP host validation", () => {
  it("blocks loopback, private, link-local and reserved IPv4 ranges", () => {
    for (const address of [
      "127.0.0.1",
      "10.0.0.8",
      "172.20.1.2",
      "192.168.1.5",
      "192.0.2.1",
      "192.31.196.1",
      "192.52.193.1",
      "192.175.48.1",
      "169.254.10.20",
      "100.64.0.1",
      "198.18.0.1",
      "203.0.113.12",
      "192.88.99.1",
      "224.0.0.1",
    ]) {
      assert.equal(isPrivateMailAddress(address), true, address);
    }
  });

  it("rejects IPv6 special-purpose and non-global address space", () => {
    for (const address of [
      "2001::1",
      "2001:2::1",
      "2001:20::1",
      "2002:0808:0808::1",
      "3fff::1",
      "fec0::1",
      "abcd::1",
      "64:ff9b::808:808",
    ]) {
      assert.equal(isPrivateMailAddress(address), true, address);
    }
    assert.equal(isPrivateMailAddress("2001:4860:4860::8888"), false);
    assert.equal(isPrivateMailAddress("2606:4700:4700::1111"), false);
    assert.equal(isPrivateMailAddress("8.8.8.8"), false);
  });

  it("blocks loopback, unique-local, link-local and mapped-private IPv6", () => {
    for (const address of [
      "::",
      "::1",
      "fc00::1",
      "fd12::1",
      "fe80::1",
      "ff02::1",
      "2001:db8::1",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
    ]) {
      assert.equal(isPrivateMailAddress(address), true, address);
    }
  });

  it("pins to a public IPv4 address and rejects mixed public/private DNS answers", () => {
    assert.deepEqual(selectPublicMailTarget("imap.example.test", [
      { address: "2001:4860:4860::8888", family: 6 },
      { address: "8.8.8.8", family: 4 },
    ]), { address: "8.8.8.8", family: 4 });
    assert.throws(() => selectPublicMailTarget("imap.example.test", [
      { address: "8.8.8.8", family: 4 },
      { address: "10.0.0.4", family: 4 },
    ]), /public IP addresses/);
  });

  it("rejects inconsistent or invalid DNS address-family results", () => {
    assert.throws(() => selectPublicMailTarget("imap.example.test", [
      { address: "2001:4860:4860::8888", family: 4 },
    ]), /public IP addresses/);
    assert.throws(() => selectPublicMailTarget("imap.example.test", [
      { address: "8.8.8.8", family: 6 },
    ]), /public IP addresses/);
    assert.throws(() => selectPublicMailTarget("imap.example.test", [
      { address: "8.8.8.8", family: 99 },
    ]), /public IP addresses/);
  });

  it("rejects literal IP addresses and local hostnames before connecting", async () => {
    await assert.rejects(resolvePublicMailHost("127.0.0.1"), /public DNS hostname/);
    await assert.rejects(resolvePublicMailHost("localhost"), /Private mail server hostnames/);
    await assert.rejects(resolvePublicMailHost("mail.local"), /Private mail server hostnames/);
  });
});
