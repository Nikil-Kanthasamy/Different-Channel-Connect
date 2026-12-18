import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ProviderRateLimitError } from "../src/email/http-response.js";
import {
  buildGoogleAuthorizationUrl,
  buildMicrosoftAuthorizationUrl,
  createOAuthState,
  createPkcePair,
  exchangeGoogleCode,
  exchangeMicrosoftCode,
  fetchEmailOAuthProfile,
  ProviderAuthorizationError,
  verifyOAuthState,
} from "../src/email/oauth.js";

const secret = "test-state-secret-with-at-least-thirty-two-characters";

describe("email OAuth helpers", () => {
  it("signs and verifies an expiring OAuth state", () => {
    const { state } = createOAuthState({ tenantId: "tenant-1", agentId: "agent-1" }, secret, 1000);
    const payload = verifyOAuthState(state, secret, 2000);
    assert.equal(payload.tenantId, "tenant-1");
    assert.equal(payload.agentId, "agent-1");
  });

  it("rejects tampered and expired OAuth state", () => {
    const { state } = createOAuthState({ tenantId: "tenant-1", agentId: "agent-1" }, secret, 1000);
    assert.throws(() => verifyOAuthState(state + "x", secret, 2000));
    assert.throws(() => verifyOAuthState("a".repeat(5000), secret, 2000));
    assert.throws(() => verifyOAuthState("not-a-state", secret, 2000));
    assert.throws(() => verifyOAuthState(state, secret, 700_000));
  });

  it("creates PKCE verifier and challenge", () => {
    const pair = createPkcePair();
    assert.ok(pair.verifier.length >= 43);
    assert.notEqual(pair.verifier, pair.challenge);
  });

  it("builds Gmail authorization URL with offline access and PKCE", () => {
    const url = new URL(buildGoogleAuthorizationUrl({
      state: "signed-state",
      codeChallenge: "challenge",
      env: {
        GOOGLE_CLIENT_ID: "client",
        GOOGLE_CLIENT_SECRET: "secret",
        GOOGLE_REDIRECT_URI: "https://example.com/callback",
      },
    }));
    assert.equal(url.hostname, "accounts.google.com");
    assert.equal(url.searchParams.get("access_type"), "offline");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.ok(url.searchParams.get("scope")?.includes("gmail.send"));
  });

  it("bounds Google and Microsoft token exchanges and rejects redirects", async () => {
    for (const provider of ["google", "microsoft"] as const) {
      let requestInit: RequestInit | undefined;
      const fetcher: typeof fetch = async (_input, init) => {
        requestInit = init;
        return new Response(JSON.stringify({ access_token: "access-token" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };
      const env = provider === "google"
        ? {
            GOOGLE_CLIENT_ID: "client",
            GOOGLE_CLIENT_SECRET: "secret",
            GOOGLE_REDIRECT_URI: "https://example.com/callback",
          }
        : {
            MICROSOFT_CLIENT_ID: "client",
            MICROSOFT_CLIENT_SECRET: "secret",
            MICROSOFT_REDIRECT_URI: "https://example.com/callback",
          };
      const input = { code: "authorization-code", codeVerifier: "pkce-verifier", env, fetcher };
      const tokens = provider === "google"
        ? await exchangeGoogleCode(input)
        : await exchangeMicrosoftCode(input);
      assert.equal(tokens.access_token, "access-token");
      assert.equal(requestInit?.redirect, "error");
      assert.ok(requestInit?.signal instanceof AbortSignal);
      assert.equal(requestInit.signal.aborted, false);
    }
  });

  it("preserves Retry-After for OAuth token exchange and mailbox profile throttling", async () => {
    const retryAfter = new Date(Date.now() + 30_000).toUTCString();
    await assert.rejects(exchangeGoogleCode({
      code: "authorization-code",
      codeVerifier: "pkce-verifier",
      env: {
        GOOGLE_CLIENT_ID: "client",
        GOOGLE_CLIENT_SECRET: "secret",
        GOOGLE_REDIRECT_URI: "https://example.com/callback",
      },
      fetcher: async () => new Response(JSON.stringify({ error: "rate_limit" }), {
        status: 429,
        headers: { "Retry-After": retryAfter },
      }),
    }), (error: unknown) => {
      assert.ok(error instanceof ProviderRateLimitError);
      assert.ok((error.retryAfterMs ?? 0) > 0);
      return true;
    });

    await assert.rejects(fetchEmailOAuthProfile("gmail", "access-token", async () => new Response(
      JSON.stringify({ error: { message: "rate limited" } }),
      { status: 429, headers: { "Retry-After": "17" } },
    )), (error: unknown) => {
      assert.ok(error instanceof ProviderRateLimitError);
      assert.equal(error.retryAfterMs, 17_000);
      return true;
    });
  });

  it("classifies 401 and 403 mailbox profile responses as permanent authorization failures", async () => {
    for (const status of [401, 403] as const) {
      await assert.rejects(
        fetchEmailOAuthProfile("outlook", "access-token", async () => new Response(
          JSON.stringify({ error: "authorization rejected" }),
          { status },
        )),
        (error: unknown) => {
          assert.ok(error instanceof ProviderAuthorizationError);
          assert.equal(error.provider, "outlook");
          assert.equal(error.status, status);
          return true;
        },
      );
    }
  });

  it("bounds OAuth mailbox profile requests and rejects redirects", async () => {
    for (const provider of ["gmail", "outlook"] as const) {
      let requestedUrl = "";
      let requestInit: RequestInit | undefined;
      const fetcher: typeof fetch = async (input, init) => {
        requestedUrl = String(input);
        requestInit = init;
        return new Response(JSON.stringify(provider === "gmail"
          ? { emailAddress: "user@example.test" }
          : { id: "user-id", mail: "user@example.test" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };
      const profile = await fetchEmailOAuthProfile(provider, "access-token", fetcher);
      assert.equal(profile.emailAddress ?? profile.mail, "user@example.test");
      assert.ok(requestedUrl.startsWith(provider === "gmail"
        ? "https://gmail.googleapis.com/"
        : "https://graph.microsoft.com/"));
      assert.equal(requestInit?.redirect, "error");
      assert.ok(requestInit?.signal instanceof AbortSignal);
      assert.equal(requestInit.signal.aborted, false);
    }
  });

  it("cancels oversized OAuth token and mailbox profile response streams", async () => {
    const oversizedResponse = (limit: number, onCancel: () => void) => new Response(
      new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new Uint8Array(limit + 1)); },
        cancel() { onCancel(); },
      }),
      { status: 200 },
    );

    let tokenCancelled = false;
    await assert.rejects(exchangeGoogleCode({
      code: "authorization-code",
      codeVerifier: "pkce-verifier",
      env: {
        GOOGLE_CLIENT_ID: "client",
        GOOGLE_CLIENT_SECRET: "secret",
        GOOGLE_REDIRECT_URI: "https://example.com/callback",
      },
      fetcher: async () => oversizedResponse(64 * 1024, () => { tokenCancelled = true; }),
    }), /size limit/);
    assert.equal(tokenCancelled, true);

    let profileCancelled = false;
    await assert.rejects(fetchEmailOAuthProfile(
      "gmail",
      "access-token",
      async () => oversizedResponse(256 * 1024, () => { profileCancelled = true; }),
    ), /size limit/);
    assert.equal(profileCancelled, true);
  });

  it("builds Microsoft authorization URL with mail scopes", () => {
    const url = new URL(buildMicrosoftAuthorizationUrl({
      state: "signed-state",
      codeChallenge: "challenge",
      env: {
        MICROSOFT_CLIENT_ID: "client",
        MICROSOFT_CLIENT_SECRET: "secret",
        MICROSOFT_REDIRECT_URI: "https://example.com/callback",
      },
    }));
    assert.equal(url.hostname, "login.microsoftonline.com");
    assert.ok(url.searchParams.get("scope")?.includes("Mail.ReadWrite"));
    assert.ok(url.searchParams.get("scope")?.includes("Mail.Send"));
  });
});
