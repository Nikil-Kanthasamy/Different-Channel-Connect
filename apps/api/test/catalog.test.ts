import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getProvider } from "../src/channels/catalog.js";

describe("provider capability catalog", () => {
  it("advertises native LinkedIn member publishing without claiming inbox access", () => {
    const linkedin = getProvider("linkedin");
    assert.ok(linkedin);
    assert.deepEqual(linkedin.capabilities, ["publish_member_posts"]);
    assert.equal(linkedin.capabilities.includes("read_messages"), false);
    assert.equal(linkedin.capabilities.includes("send_messages"), false);
    assert.equal(linkedin.capabilities.includes("list_conversations"), false);
  });
});
