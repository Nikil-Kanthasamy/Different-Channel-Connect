import { createHmac, timingSafeEqual } from "node:crypto";

export interface InstagramProfile {
  id: string;
  username?: string;
}

export interface InstagramSendInput {
  instagramUserId: string;
  accessToken: string;
  recipientId: string;
  text: string;
  graphApiVersion: string;
}

function graphVersion(value: string): string {
  if (!/^v\d+\.\d+$/.test(value)) throw new Error("INSTAGRAM_GRAPH_API_VERSION must look like vNN.N");
  return value;
}

async function readJson<T>(response: Response): Promise<T & { error?: { message?: string } }> {
  const body = await response.text();
  let data: T & { error?: { message?: string } };
  try { data = (body ? JSON.parse(body) : {}) as T & { error?: { message?: string } }; }
  catch { throw new Error("Instagram returned an invalid JSON response"); }
  if (!response.ok) throw new Error("Instagram API " + response.status + ": " + (data.error?.message ?? body.slice(0, 300)));
  return data;
}

/** Verifies an Instagram professional-account token against Instagram Login. */
export async function getInstagramProfile(
  accessToken: string,
  graphApiVersion: string,
  fetcher: typeof fetch = fetch,
): Promise<InstagramProfile> {
  if (!accessToken.trim()) throw new Error("Instagram access token is required");
  const version = graphVersion(graphApiVersion);
  const url = new URL("https://graph.instagram.com/" + version + "/me");
  url.searchParams.set("fields", "user_id,username");
  const data = await readJson<{ user_id?: string; id?: string; username?: string }>(await fetcher(url, { headers: { Authorization: "Bearer " + accessToken }, redirect: "error" }));
  const id = data.user_id ?? data.id;
  if (!id || !/^\d{5,32}$/.test(id)) throw new Error("Instagram profile response did not include a valid professional account ID");
  return { id, username: data.username };
}

/** Sends a reply to a person who has already initiated an Instagram conversation. */
export async function sendInstagramText(
  input: InstagramSendInput,
  fetcher: typeof fetch = fetch,
): Promise<{ externalMessageId: string; acceptedAt: Date }> {
  if (!input.instagramUserId.trim() || !input.accessToken.trim()) throw new Error("Instagram account ID and access token are required");
  if (!/^\d{5,32}$/.test(input.recipientId)) throw new Error("Instagram recipient ID is invalid");
  if (!input.text.trim() || input.text.length > 1000) throw new Error("Instagram message text must contain between 1 and 1000 characters");
  const version = graphVersion(input.graphApiVersion);
  const response = await fetcher("https://graph.instagram.com/" + version + "/" + encodeURIComponent(input.instagramUserId) + "/messages", {
    method: "POST",
    headers: { Authorization: "Bearer " + input.accessToken, "Content-Type": "application/json" },
    redirect: "error",
    body: JSON.stringify({ recipient: { id: input.recipientId }, message: { text: input.text } }),
  });
  const data = await readJson<{ message_id?: string; recipient_id?: string }>(response);
  if (!data.message_id) throw new Error("Instagram API response did not include a message ID");
  return { externalMessageId: data.message_id, acceptedAt: new Date() };
}

export interface InstagramInboundMessage {
  instagramUserId: string;
  senderId: string;
  externalMessageId: string;
  timestamp: Date;
  text?: string;
}

/** Normalizes Instagram Login messaging webhook events; ignores delivery-only events. */
export function normalizeInstagramWebhook(payload: unknown): InstagramInboundMessage[] {
  if (typeof payload !== "object" || payload === null) return [];
  const root = payload as { object?: string; entry?: unknown[] };
  if (root.object !== "instagram") return [];
  const entries = root.entry;
  if (!Array.isArray(entries)) return [];
  const output: InstagramInboundMessage[] = [];
  for (const item of entries) {
    if (typeof item !== "object" || item === null) continue;
    const entry = item as { id?: string; messaging?: unknown[] };
    if (!entry.id || !Array.isArray(entry.messaging)) continue;
    for (const raw of entry.messaging) {
      if (typeof raw !== "object" || raw === null) continue;
      const event = raw as {
        sender?: { id?: string }; timestamp?: number;
        message?: { mid?: string; text?: string; is_echo?: boolean };
      };
      if (!event.sender?.id || !event.message?.mid || !event.message.text || event.message.is_echo) continue;
      const timestamp = new Date(Number(event.timestamp));
      if (Number.isNaN(timestamp.getTime())) continue;
      output.push({
        instagramUserId: entry.id,
        senderId: event.sender.id,
        externalMessageId: event.message.mid,
        timestamp,
        text: event.message.text,
      });
    }
  }
  return output;
}

export function verifyInstagramWebhookSignature(rawBody: Buffer, signature: string | undefined, appSecret: string): boolean {
  if (!signature || !/^sha256=[a-f0-9]{64}$/i.test(signature) || !appSecret) return false;
  const expected = Buffer.from("sha256=" + createHmac("sha256", appSecret).update(rawBody).digest("hex"));
  const supplied = Buffer.from(signature);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}
