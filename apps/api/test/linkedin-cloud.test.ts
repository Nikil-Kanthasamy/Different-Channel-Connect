import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createLinkedInMemberPost, getLinkedInProfile, LinkedInApiError } from "../src/channels/linkedin-cloud.js";

describe("LinkedIn native member posting", () => {
  it("verifies a member profile through OpenID Connect", async () => {
    const profile = await getLinkedInProfile("member-token", async (url, init) => {
      assert.equal(String(url), "https://api.linkedin.com/v2/userinfo");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer member-token");
      return new Response(JSON.stringify({ sub: "abc123_member", name: "Member", email: "member@example.com" }));
    });
    assert.deepEqual(profile, { id: "abc123_member", name: "Member", email: "member@example.com" });
  });

  it("publishes a text post with the member URN and versioned REST headers", async () => {
    const result = await createLinkedInMemberPost({
      accessToken: "member-token", memberId: "abc123_member", text: "Hello LinkedIn", version: "202612",
    }, async (url, init) => {
      assert.equal(String(url), "https://api.linkedin.com/rest/posts");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("LinkedIn-Version"), "202612");
      assert.equal(headers.get("X-Restli-Protocol-Version"), "2.0.0");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        author: "urn:li:person:abc123_member",
        commentary: "Hello LinkedIn",
        visibility: "PUBLIC",
        distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
        lifecycleState: "PUBLISHED",
        isReshareDisabledByAuthor: false,
      });
      return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:123456" } });
    });
    assert.equal(result.postId, "urn:li:share:123456");
    assert.ok(result.acceptedAt instanceof Date);
  });

  it("rejects unsupported API versions, invalid members, and empty text before network calls", async () => {
    let calls = 0;
    const fetcher = async () => { calls += 1; return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:1" } }); };
    await assert.rejects(() => createLinkedInMemberPost({ accessToken: "token", memberId: "abc123", text: "post", version: "latest" }, fetcher), /YYYYMM/);
    await assert.rejects(() => createLinkedInMemberPost({ accessToken: "token", memberId: "bad id", text: "post", version: "202612" }, fetcher), /member ID is invalid/);
    await assert.rejects(() => createLinkedInMemberPost({ accessToken: "token", memberId: "abc123", text: " ", version: "202612" }, fetcher), /between 1 and 3000/);
    assert.equal(calls, 0);
  });

  it("preserves the HTTP status for auth and permission failures", async () => {
    await assert.rejects(() => createLinkedInMemberPost({
      accessToken: "token", memberId: "abc123", text: "post", version: "202612",
    }, async () => new Response(JSON.stringify({ message: "Invalid token" }), { status: 401 })),
    (error: unknown) => error instanceof LinkedInApiError && error.status === 401 && /Invalid token/.test(error.message));
    await assert.rejects(() => createLinkedInMemberPost({
      accessToken: "token", memberId: "abc123", text: "post", version: "202612",
    }, async () => new Response(JSON.stringify({ message: "Not enough permissions" }), { status: 403 })),
    (error: unknown) => error instanceof LinkedInApiError && error.status === 403 && /Not enough permissions/.test(error.message));
    await assert.rejects(() => createLinkedInMemberPost({
      accessToken: "token", memberId: "abc123", text: "post", version: "202612",
    }, async () => new Response(JSON.stringify({ message: "Resource level throttle limit reached" }), { status: 429 })),
    (error: unknown) => error instanceof LinkedInApiError && error.status === 429 && /throttle limit/.test(error.message));
  });
});
