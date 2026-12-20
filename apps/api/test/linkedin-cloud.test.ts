import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildLinkedInAuthorizationUrl, exchangeLinkedInCode, createLinkedInMemberPost, createLinkedInOrganizationPost, getLinkedInProfile, LinkedInApiError, refreshLinkedInToken, uploadLinkedInOrganizationImage } from "../src/channels/linkedin-cloud.js";

describe("LinkedIn native member posting", () => {

  it("requests organization publishing scope in the native OAuth consent URL", () => {
    const url = new URL(buildLinkedInAuthorizationUrl({
      state: "signed-state",
      env: {
        LINKEDIN_CLIENT_ID: "client-id",
        LINKEDIN_CLIENT_SECRET: "client-secret",
        LINKEDIN_REDIRECT_URI: "https://app.example.test/oauth/linkedin/callback",
        LINKEDIN_ORGANIZATION_PUBLISHING_ENABLED: "true",
      } as NodeJS.ProcessEnv,
    }));
    assert.equal(url.origin, "https://www.linkedin.com");
    assert.equal(url.searchParams.get("scope"), "openid profile email w_member_social w_organization_social");
    assert.equal(url.searchParams.get("state"), "signed-state");
  });


  it("verifies a member profile through OpenID Connect", async () => {
    const profile = await getLinkedInProfile("member-token", async (url, init) => {
      assert.equal(String(url), "https://api.linkedin.com/v2/userinfo");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer member-token");
      assert.ok(init?.signal, "LinkedIn profile requests must have a timeout");
      return new Response(JSON.stringify({ sub: "abc123_member", name: "Member", email: "member@example.com" }));
    });
    assert.deepEqual(profile, { id: "abc123_member", name: "Member", email: "member@example.com" });
  });

  it("bounds the LinkedIn authorization-code exchange and rejects redirects", async () => {
    const result = await exchangeLinkedInCode({
      code: "authorization-code",
      env: {
        LINKEDIN_CLIENT_ID: "client-id",
        LINKEDIN_CLIENT_SECRET: "client-secret",
        LINKEDIN_REDIRECT_URI: "https://app.example.test/oauth/linkedin/callback",
      } as NodeJS.ProcessEnv,
      fetcher: async (url, init) => {
        assert.equal(String(url), "https://www.linkedin.com/oauth/v2/accessToken");
        assert.equal(init?.method, "POST");
        assert.equal(init?.redirect, "error");
        assert.ok(init?.signal, "LinkedIn authorization-code exchange must have a timeout");
        const form = new URLSearchParams(String(init?.body));
        assert.equal(form.get("grant_type"), "authorization_code");
        assert.equal(form.get("code"), "authorization-code");
        return new Response(JSON.stringify({ access_token: "exchanged-token", expires_in: 3600 }), { status: 200 });
      },
    });
    assert.equal(result.access_token, "exchanged-token");
  });

  it("refreshes LinkedIn OAuth tokens using the refresh-token grant", async () => {
    const result = await refreshLinkedInToken({
      refreshToken: "refresh-secret",
      env: {
        LINKEDIN_CLIENT_ID: "client-id",
        LINKEDIN_CLIENT_SECRET: "client-secret",
        LINKEDIN_REDIRECT_URI: "https://app.example.test/oauth/linkedin/callback",
      } as NodeJS.ProcessEnv,
      fetcher: async (url, init) => {
        assert.equal(String(url), "https://www.linkedin.com/oauth/v2/accessToken");
        assert.equal(init?.method, "POST");
        const form = new URLSearchParams(String(init?.body));
        assert.equal(form.get("grant_type"), "refresh_token");
        assert.equal(form.get("refresh_token"), "refresh-secret");
        assert.equal(form.get("client_id"), "client-id");
        assert.equal(form.get("client_secret"), "client-secret");
        return new Response(JSON.stringify({ access_token: "new-access", expires_in: 3600 }), { status: 200 });
      },
    });
    assert.equal(result.access_token, "new-access");
    assert.equal(result.expires_in, 3600);
    assert.equal(result.refresh_token, undefined);
  });

  it("publishes a text post with the member URN and versioned REST headers", async () => {
    const result = await createLinkedInMemberPost({
      accessToken: "member-token", memberId: "abc123_member", text: "Hello LinkedIn", version: "202612",
    }, async (url, init) => {
      assert.equal(String(url), "https://api.linkedin.com/rest/posts");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("LinkedIn-Version"), "202612");
      assert.equal(headers.get("X-Restli-Protocol-Version"), "2.0.0");
      assert.ok(init?.signal, "LinkedIn publishing requests must have a timeout");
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
    }, async () => new Response(JSON.stringify({ message: "Resource level throttle limit reached" }), { status: 429, headers: { "Retry-After": "55" } })),
    (error: unknown) => error instanceof LinkedInApiError && error.status === 429
      && error.retryAfterMs === 55_000 && /throttle limit/.test(error.message));
  });
});

describe("LinkedIn organization publishing and media", () => {
  it("initializes an organization-owned image upload, transfers bytes, and waits until the image is available", async () => {
    const calls: Array<{ url: string; method: string; headers: Headers }> = [];
    const result = await uploadLinkedInOrganizationImage({
      accessToken: "organization-token",
      organizationId: "123456",
      image: new Uint8Array([1, 2, 3, 4]),
      mimeType: "image/png",
      version: "202612",
    }, async (url, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(url), method: init?.method ?? "GET", headers });
      assert.ok(init?.signal, "LinkedIn image requests must have a timeout");
      if (calls.length === 1) {
        assert.deepEqual(JSON.parse(String(init?.body)), {
          initializeUploadRequest: { owner: "urn:li:organization:123456" },
        });
        return new Response(JSON.stringify({
          value: { uploadUrl: "https://www.linkedin.com/dms-uploads/test-upload", image: "urn:li:image:asset_123" },
        }));
      }
      if (calls.length === 2) {
        assert.equal(String(url), "https://www.linkedin.com/dms-uploads/test-upload");
        assert.equal(init?.method, "PUT");
        assert.equal(headers.get("Content-Type"), "image/png");
        assert.equal(await new Response(init?.body).arrayBuffer().then((b) => b.byteLength), 4);
        return new Response(null, { status: 201 });
      }
      assert.equal(String(url), "https://api.linkedin.com/rest/images/urn%3Ali%3Aimage%3Aasset_123");
      assert.equal(init?.method, "GET");
      assert.equal(headers.get("LinkedIn-Version"), "202612");
      return new Response(JSON.stringify({ status: "AVAILABLE" }));
    }, { pollIntervalMs: 0, sleep: async () => {} });
    assert.deepEqual(result, { imageUrn: "urn:li:image:asset_123" });
    assert.equal(calls.length, 3);
    assert.equal(calls[0].headers.get("LinkedIn-Version"), "202612");
  });

  it("waits for processing, fails closed on processing errors, and times out without publishing", async () => {
    const makeFetcher = (statuses: string[]) => {
      let calls = 0;
      return {
        fetcher: async (url: string | URL | Request, init?: RequestInit) => {
          calls += 1;
          if (calls === 1) return new Response(JSON.stringify({
            value: { uploadUrl: "https://www.linkedin.com/dms-uploads/test-upload", image: "urn:li:image:asset_123" },
          }));
          if (calls === 2) return new Response(null, { status: 201 });
          assert.match(String(url), /api\.linkedin\.com\/rest\/images\//);
          assert.equal(init?.method, "GET");
          return new Response(JSON.stringify({ status: statuses.shift() }));
        },
        calls: () => calls,
      };
    };
    const processing = makeFetcher(["PROCESSING", "AVAILABLE"]);
    const result = await uploadLinkedInOrganizationImage({
      accessToken: "token", organizationId: "123", image: new Uint8Array([1]), mimeType: "image/png", version: "202612",
    }, processing.fetcher, { pollIntervalMs: 0, sleep: async () => {} });
    assert.equal(result.imageUrn, "urn:li:image:asset_123");
    assert.equal(processing.calls(), 4);

    const failed = makeFetcher(["PROCESSING_FAILED"]);
    await assert.rejects(() => uploadLinkedInOrganizationImage({
      accessToken: "token", organizationId: "123", image: new Uint8Array([1]), mimeType: "image/png", version: "202612",
    }, failed.fetcher, { pollIntervalMs: 0, sleep: async () => {} }), /could not process/);

    const pending = makeFetcher(["PROCESSING", "PROCESSING"]);
    await assert.rejects(() => uploadLinkedInOrganizationImage({
      accessToken: "token", organizationId: "123", image: new Uint8Array([1]), mimeType: "image/png", version: "202612",
    }, pending.fetcher, { pollIntervalMs: 0, maxPollAttempts: 2, sleep: async () => {} }), /still processing/);
  });

  it("rejects untrusted LinkedIn upload URLs and invalid image data before transfer", async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      return new Response(JSON.stringify({
        value: { uploadUrl: "https://attacker.example/upload", image: "urn:li:image:asset_123" },
      }));
    };
    await assert.rejects(() => uploadLinkedInOrganizationImage({
      accessToken: "token", organizationId: "123", image: new Uint8Array([1]), mimeType: "image/png", version: "202612",
    }, fetcher), /untrusted image upload URL/);
    await assert.rejects(() => uploadLinkedInOrganizationImage({
      accessToken: "token", organizationId: "123", image: new Uint8Array([1]), mimeType: "image/svg+xml", version: "202612",
    }, fetcher), /JPEG, PNG, or GIF/);
    assert.equal(calls, 1);
  });

  it("rejects LinkedIn upload URLs containing credentials or nonstandard ports", async () => {
    for (const uploadUrl of [
      "https://user:secret@www.linkedin.com/dms-uploads/test-upload",
      "https://www.linkedin.com:8443/dms-uploads/test-upload",
      "https://attacker.licdn.com.evil.example/upload",
    ]) {
      let calls = 0;
      await assert.rejects(() => uploadLinkedInOrganizationImage({
        accessToken: "token",
        organizationId: "123",
        image: new Uint8Array([1]),
        mimeType: "image/png",
        version: "202612",
      }, async () => {
        calls += 1;
        return new Response(JSON.stringify({
          value: { uploadUrl, image: "urn:li:image:asset_123" },
        }));
      }), /untrusted image upload URL/);
      assert.equal(calls, 1);
    }
  });

  it("publishes an organization post with its organization URN and optional image asset", async () => {
    const result = await createLinkedInOrganizationPost({
      accessToken: "organization-token",
      organizationId: "123456",
      text: "Company announcement",
      imageUrn: "urn:li:image:asset_123",
      version: "202612",
    }, async (url, init) => {
      assert.equal(String(url), "https://api.linkedin.com/rest/posts");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("LinkedIn-Version"), "202612");
      assert.equal(headers.get("X-Restli-Protocol-Version"), "2.0.0");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        author: "urn:li:organization:123456",
        commentary: "Company announcement",
        visibility: "PUBLIC",
        distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
        content: { media: { title: "Image", id: "urn:li:image:asset_123" } },
        lifecycleState: "PUBLISHED",
        isReshareDisabledByAuthor: false,
      });
      return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:org123" } });
    });
    assert.equal(result.postId, "urn:li:share:org123");
  });

  it("rejects invalid organization identifiers and image URNs without network calls", async () => {
    let calls = 0;
    const fetcher = async () => { calls += 1; return new Response(null, { status: 201, headers: { "x-restli-id": "post" } }); };
    await assert.rejects(() => createLinkedInOrganizationPost({
      accessToken: "token", organizationId: "not-an-id", text: "hello", version: "202612",
    }, fetcher), /organization ID is invalid/);
    await assert.rejects(() => createLinkedInOrganizationPost({
      accessToken: "token", organizationId: "123", text: "hello", imageUrn: "urn:li:video:bad", version: "202612",
    }, fetcher), /image URN is invalid/);
    assert.equal(calls, 0);
  });
  it("cancels provider response streams that exceed 256 * 1024 bytes", async () => {
    let cancelled = false;
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(256 * 1024+1))); },
      cancel() { cancelled = true; },
    });
    await assert.rejects(() => getLinkedInProfile("token", async () => new Response(oversized)), /size limit/);
    assert.equal(cancelled, true);
  });
});