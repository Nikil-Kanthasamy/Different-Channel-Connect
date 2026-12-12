import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildLinkedInAuthorizationUrl,
  exchangeLinkedInCode,
  getLinkedInOAuthConfig,
} from "../src/channels/linkedin-cloud.js";

const env = {
  LINKEDIN_CLIENT_ID: "client-id",
  LINKEDIN_CLIENT_SECRET: "client-secret",
  LINKEDIN_REDIRECT_URI: "https://app.example.com/api/v1/oauth/linkedin/callback",
};

describe("LinkedIn OAuth", () => {
  it("requests only the self-service member publishing scope by default", () => {
    const url = new URL(buildLinkedInAuthorizationUrl({ state: "signed-state", env }));
    assert.equal(url.origin, "https://www.linkedin.com");
    assert.equal(url.pathname, "/oauth/v2/authorization");
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("client_id"), "client-id");
    assert.equal(url.searchParams.get("redirect_uri"), env.LINKEDIN_REDIRECT_URI);
    assert.equal(url.searchParams.get("state"), "signed-state");
    assert.equal(url.searchParams.get("scope"), "openid profile email w_member_social");
  });


  it("requests organization publishing only when the app is approved and explicitly enabled", () => {
    const url = new URL(buildLinkedInAuthorizationUrl({
      state: "signed-state",
      env: { ...env, LINKEDIN_ORGANIZATION_PUBLISHING_ENABLED: "true" },
    }));
    assert.equal(url.searchParams.get("scope"), "openid profile email w_member_social w_organization_social");
  });

  it("requires all LinkedIn OAuth app settings", () => {
    assert.equal(getLinkedInOAuthConfig({}), undefined);
    assert.deepEqual(getLinkedInOAuthConfig(env), {
      clientId: "client-id",
      clientSecret: "client-secret",
      redirectUri: env.LINKEDIN_REDIRECT_URI,
    });
  });

  it("exchanges an authorization code server-side", async () => {
    const result = await exchangeLinkedInCode({ code: "auth-code", env, fetcher: async (url, init) => {
      assert.equal(String(url), "https://www.linkedin.com/oauth/v2/accessToken");
      assert.equal(init?.method, "POST");
      const form = new URLSearchParams(String(init?.body));
      assert.equal(form.get("grant_type"), "authorization_code");
      assert.equal(form.get("code"), "auth-code");
      assert.equal(form.get("client_id"), "client-id");
      assert.equal(form.get("client_secret"), "client-secret");
      assert.equal(form.get("redirect_uri"), env.LINKEDIN_REDIRECT_URI);
      return new Response(JSON.stringify({
        access_token: "access-token",
        refresh_token: "refresh-token",
        expires_in: 5184000,
        scope: "openid profile email w_member_social",
      }), { status: 200 });
    }});
    assert.equal(result.access_token, "access-token");
    assert.equal(result.refresh_token, "refresh-token");
    assert.equal(result.expires_in, 5184000);
  });

  it("surfaces token exchange failures without returning tokens", async () => {
    await assert.rejects(() => exchangeLinkedInCode({
      code: "bad-code", env,
      fetcher: async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
    }), /invalid_grant/);
  });
});
