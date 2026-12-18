import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import {
  getInstagramProfile, normalizeInstagramReactionWebhook, normalizeInstagramWebhook, refreshInstagramLongLivedToken, sendInstagramReaction, sendInstagramText, verifyInstagramWebhookSignature,
} from "../src/channels/instagram-cloud.js";

describe("Instagram Login messaging", () => {
  it("verifies a professional account profile using bearer authentication", async () => {
    const profile = await getInstagramProfile("instagram-token", "v23.0", async (url, init) => {
      assert.equal(String(url), "https://graph.instagram.com/v23.0/me?fields=user_id%2Cusername");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer instagram-token");
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal, "Instagram profile requests must have a timeout");
      return new Response(JSON.stringify({ user_id: "17841400000000001", username: "brand" }));
    });
    assert.deepEqual(profile, { id: "17841400000000001", username: "brand" });
  });

  it("bounds long-lived token refresh requests and propagates lease cancellation", async () => {
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    const result = await refreshInstagramLongLivedToken(
      "long-lived-instagram-token",
      async (url, init) => {
        assert.equal(new URL(String(url)).hostname, "graph.instagram.com");
        requestSignal = init?.signal as AbortSignal | undefined;
        return new Response(JSON.stringify({
          access_token: "replacement-long-lived-instagram-token",
          token_type: "bearer",
          expires_in: 5_000_000,
        }));
      },
      controller.signal,
    );
    assert.equal(result.accessToken, "replacement-long-lived-instagram-token");
    assert.ok(requestSignal);
    assert.equal(requestSignal.aborted, false);
    controller.abort(new Error("lease lost"));
    assert.equal(requestSignal.aborted, true);
  });

  it("rejects an invalid Graph API version and invalid account identity", async () => {
    await assert.rejects(() => getInstagramProfile("token", "latest", async () => new Response("{}")), /must look like/);
    await assert.rejects(() => getInstagramProfile("token", "v23.0", async () => new Response(JSON.stringify({ username: "brand" }))), /valid professional account ID/);
  });

  it("sends a text reply through the Instagram Login Send API", async () => {
    const result = await sendInstagramText({
      instagramUserId: "17841400000000001", accessToken: "token", recipientId: "1234567890123",
      text: "Thanks for reaching out", graphApiVersion: "v23.0",
    }, async (url, init) => {
      assert.equal(String(url), "https://graph.instagram.com/v23.0/17841400000000001/messages");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer token");
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal, "Instagram messaging requests must have a timeout");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        recipient: { id: "1234567890123" }, message: { text: "Thanks for reaching out" },
      });
      return new Response(JSON.stringify({ recipient_id: "1234567890123", message_id: "igmid.123" }));
    });
    assert.equal(result.externalMessageId, "igmid.123");
    assert.ok(result.acceptedAt instanceof Date);
  });

  it("surfaces Meta Business Agent thread ownership errors without retrying", async () => {
    let calls = 0;
    await assert.rejects(() => sendInstagramText({
      instagramUserId: "17841400000000001", accessToken: "token", recipientId: "1234567890123",
      text: "Hello", graphApiVersion: "v23.0",
    }, async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: {
        message: "This app does not own the conversation", code: 100, error_subcode: 2534037,
      } }), { status: 400 });
    }), /currently controlled by Meta Business Agent.*pass_thread_control/);
    assert.equal(calls, 1);
  });

  it("rejects invalid recipients and messages over 1000 characters before sending", async () => {
    let calls = 0;
    const fetcher = async () => { calls += 1; return new Response("{}"); };
    await assert.rejects(() => sendInstagramText({
      instagramUserId: "17841400000000001", accessToken: "token", recipientId: "not-an-id",
      text: "hello", graphApiVersion: "v23.0",
    }, fetcher), /recipient ID is invalid/);
    await assert.rejects(() => sendInstagramText({
      instagramUserId: "17841400000000001", accessToken: "token", recipientId: "123456",
      text: "x".repeat(1001), graphApiVersion: "v23.0",
    }, fetcher), /between 1 and 1000/);
    assert.equal(calls, 0);
  });

  it("normalizes inbound messages and ignores echoes and delivery events", () => {
    const events = normalizeInstagramWebhook({
      object: "instagram",
      entry: [{ id: "17841400000000001", messaging: [
        { sender: { id: "1234567890123" }, timestamp: 1_700_000_000_000, message: { mid: "mid.1", text: "Hello" } },
        { sender: { id: "1234567890123" }, timestamp: 1_700_000_000_003, message: { mid: "mid.3", attachments: [
          { type: "image", payload: { url: "https://scontent.cdninstagram.com/photo.jpg" } },
          { type: "video", payload: { url: "https://scontent.cdninstagram.com/video.mp4" } },
          { type: "ig_post", payload: { ig_post_media_id: "post.1", title: "Shared post" } },
          { type: "ig_reel", payload: { url: "https://scontent.cdninstagram.com/reel.mp4", title: "Reel" } },
          { type: "ephemeral", payload: { url: "https://scontent.cdninstagram.com/view-once.jpg" } },
          { type: "story", payload: { url: "https://scontent.cdninstagram.com/story.jpg" } },
          { type: "story_mention", payload: { url: "https://scontent.cdninstagram.com/story-mention.jpg" } },
        ] } },
        { sender: { id: "17841400000000001" }, timestamp: 1_700_000_000_001, message: { mid: "mid.2", text: "Echo", is_echo: true } },
        { sender: { id: "1234567890123" }, timestamp: 1_700_000_000_002, delivery: { mids: ["mid.1"] } },
      ] }],
    });
    assert.equal(events.length, 2);
    assert.equal(events[0]?.instagramUserId, "17841400000000001");
    assert.equal(events[0]?.senderId, "1234567890123");
    assert.equal(events[0]?.text, "Hello");
    assert.deepEqual(events[0]?.attachments, []);
    assert.equal(events[1]?.text, undefined);
    assert.deepEqual(events[1]?.attachments, [
      { type: "image", url: "https://scontent.cdninstagram.com/photo.jpg" },
      { type: "video", url: "https://scontent.cdninstagram.com/video.mp4" },
      { type: "ig_post", mediaId: "post.1", title: "Shared post" },
      { type: "ig_reel", url: "https://scontent.cdninstagram.com/reel.mp4", title: "Reel" },
      { type: "ephemeral" },
      { type: "story" },
      { type: "story_mention" },
    ]);
    assert.equal(events[1]?.unsupported, true);
  });

  it("preserves Business Agent handoff annotations from Instagram messages", () => {
    const events = normalizeInstagramWebhook({
      object: "instagram",
      entry: [{ id: "17841400000000001", messaging: [{
        sender: { id: "1234567890123" }, timestamp: 1_700_000_000_000,
        message: {
          mid: "mid.handoff", admin_text: "A human agent will take over this conversation.",
          handoff_reason: "human_requested",
        },
      }] }],
    });
    assert.equal(events.length, 1);
    assert.equal(events[0]?.adminText, "A human agent will take over this conversation.");
    assert.equal(events[0]?.handoffReason, "human_requested");
  });

  it("verifies Meta webhook signatures over the exact raw body", () => {
    const body = Buffer.from('{"object":"instagram"}');
    assert.equal(verifyInstagramWebhookSignature(body, undefined, "secret"), false);
    assert.equal(verifyInstagramWebhookSignature(body, "sha256=" + "0".repeat(64), "secret"), false);
    const valid = "sha256=" + createHmac("sha256", "secret").update(body).digest("hex");
    assert.equal(verifyInstagramWebhookSignature(body, valid, "secret"), true);
  });
});



  it("sends an Instagram message reaction with the native Instagram Login API", async () => {
    const result = await sendInstagramReaction({
      instagramUserId: "17841400000000001", accessToken: "token", recipientId: "1234567890123",
      messageId: "mid.inbound", action: "react", emoji: "❤️", graphApiVersion: "v23.0",
    }, async (url, init) => {
      assert.equal(String(url), "https://graph.instagram.com/v23.0/17841400000000001/messages");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer token");
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal, "Instagram reaction requests must have a timeout");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        recipient: { id: "1234567890123" }, sender_action: "react",
        payload: { message_id: "mid.inbound", reaction: "❤️" },
      });
      return new Response(JSON.stringify({ recipient_id: "1234567890123" }));
    });
    assert.ok(result.acceptedAt instanceof Date);
  });

  it("removes an Instagram message reaction without an emoji", async () => {
    await sendInstagramReaction({
      instagramUserId: "17841400000000001", accessToken: "token", recipientId: "1234567890123",
      messageId: "mid.inbound", action: "unreact", graphApiVersion: "v23.0",
    }, async (_url, init) => {
      assert.deepEqual(JSON.parse(String(init?.body)), {
        recipient: { id: "1234567890123" }, sender_action: "unreact",
        payload: { message_id: "mid.inbound" },
      });
      return new Response(JSON.stringify({ recipient_id: "1234567890123" }));
    });
  });

  it("rejects invalid Instagram reaction inputs without making a provider request", async () => {
    let calls = 0;
    const fetcher = async () => { calls += 1; return new Response("{}"); };
    await assert.rejects(() => sendInstagramReaction({
      instagramUserId: "17841400000000001", accessToken: "token", recipientId: "bad",
      messageId: "mid.inbound", action: "react", emoji: "❤️", graphApiVersion: "v23.0",
    }, fetcher), /recipient ID is invalid/);
    await assert.rejects(() => sendInstagramReaction({
      instagramUserId: "17841400000000001", accessToken: "token", recipientId: "123456",
      messageId: "mid.inbound", action: "react", emoji: "not-an-emoji", graphApiVersion: "v23.0",
    }, fetcher), /valid emoji/);
    assert.equal(calls, 0);
  });


  it("normalizes inbound Instagram react and unreact webhook events separately from messages", () => {
    const reactions = normalizeInstagramReactionWebhook({
      object: "instagram",
      entry: [{ id: "17841400000000001", messaging: [
        { sender: { id: "1234567890123" }, timestamp: 1_700_000_000_000, reaction: { mid: "mid.outbound", action: "react", reaction: "love", emoji: "❤️" } },
        { sender: { id: "1234567890123" }, timestamp: 1_700_000_000_100, reaction: { mid: "mid.outbound", action: "unreact" } },
        { sender: { id: "1234567890123" }, timestamp: 1_700_000_000_200, reaction: { mid: "mid.invalid", action: "unknown" } },
      ] }],
    });
    assert.equal(reactions.length, 2);
    assert.deepEqual(reactions.map((item) => ({
      instagramUserId: item.instagramUserId, senderId: item.senderId, targetMessageId: item.targetMessageId,
      action: item.action, reaction: item.reaction, emoji: item.emoji,
    })), [
      { instagramUserId: "17841400000000001", senderId: "1234567890123", targetMessageId: "mid.outbound", action: "react", reaction: "love", emoji: "❤️" },
      { instagramUserId: "17841400000000001", senderId: "1234567890123", targetMessageId: "mid.outbound", action: "unreact", reaction: undefined, emoji: undefined },
    ]);
    assert.ok(reactions.every((item) => item.timestamp instanceof Date));
  });

describe("Instagram long-lived token refresh", () => {
  it("refreshes through the unversioned Instagram Login endpoint and returns the provider expiry", async () => {
    const result = await refreshInstagramLongLivedToken("long-lived-instagram-token", async (url, init) => {
      assert.equal(String(url), "https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=long-lived-instagram-token");
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "error");
      return new Response(JSON.stringify({
        access_token: "refreshed-instagram-access-token",
        token_type: "bearer",
        expires_in: 5_183_944,
      }));
    });
    assert.deepEqual(result, { accessToken: "refreshed-instagram-access-token", expiresIn: 5_183_944 });
  });

  it("rejects malformed tokens and invalid refresh response lifetimes", async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      return new Response(JSON.stringify({ access_token: "refreshed-instagram-access-token", expires_in: 0 }));
    };
    await assert.rejects(() => refreshInstagramLongLivedToken(""), /access token is required/);
    await assert.rejects(() => refreshInstagramLongLivedToken("valid-token", fetcher), /valid expiry lifetime/);
    assert.equal(calls, 1);
  });

  it("rejects a non-bearer token type and a missing refreshed token", async () => {
    await assert.rejects(() => refreshInstagramLongLivedToken("valid-token", async () =>
      new Response(JSON.stringify({ access_token: "refreshed-instagram-access-token", token_type: "mac", expires_in: 3600 })),
    ), /unsupported token type/);
    await assert.rejects(() => refreshInstagramLongLivedToken("valid-token", async () =>
      new Response(JSON.stringify({ expires_in: 3600 })),
    ), /valid access token/);
  });
  it("cancels provider response streams that exceed 1024 * 1024 bytes", async () => {
    let cancelled = false;
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(1024 * 1024+1))); },
      cancel() { cancelled = true; },
    });
    await assert.rejects(() => getInstagramProfile("token", "v23.0", async () => new Response(oversized)), /size limit/);
    assert.equal(cancelled, true);
  });
  it("preserves Retry-After for Instagram send throttling", async () => {
    await assert.rejects(() => sendInstagramText({
      instagramUserId: "17841400000000001", accessToken: "token", recipientId: "123456789", text: "hello", graphApiVersion: "v23.0",
    }, async () => new Response(JSON.stringify({ error: { message: "Rate limit" } }), { status: 429, headers: { "Retry-After": "45" } })),
    (error: unknown) => error instanceof Error && error.name === "ProviderRateLimitError" && "retryAfterMs" in error && error.retryAfterMs === 45_000);
  });

});