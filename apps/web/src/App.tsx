import { FormEvent, useEffect, useState } from "react";

type Provider = { id: string; label: string; family: "messaging" | "email"; minimumAccountsPerAgent: number; capabilities: string[] };
type Account = { id: string; provider: string; externalAccountId: string; emailAddress?: string; displayName?: string; status: string };
type Folder = { id: string; name: string };
type Agent = { id: string; name: string };
type Thread = { externalThreadId: string; subject?: string; participants?: Array<{ name?: string; address?: string; displayName?: string; externalId?: string }>; lastMessageAt?: string; accountId?: string; accountAddress?: string; accountName?: string; provider?: string };
type Message = { externalMessageId: string; direction: string; receivedAt?: string; metadata?: { instagramReactions?: Array<{ senderId: string; reaction?: string; emoji?: string }> }; sender?: { externalId?: string; displayName?: string; address?: string }; subject?: string; textBody?: string; htmlBody?: string; sentAt?: string; attachments?: Array<{ fileName: string; mimeType?: string; byteSize?: number; providerFileId?: string; url?: string }> };
const API = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:4101";

async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
  }
  return btoa(binary);
}

const pendingEmailKeys = new Map<string, string>();

function getPendingEmailKey(key: string): string | null {
  const memoryValue = pendingEmailKeys.get(key);
  try {
    const stored = localStorage.getItem(key);
    return stored ?? memoryValue ?? null;
  } catch {
    return memoryValue ?? null;
  }
}

function savePendingEmailKey(key: string, value: string): void {
  pendingEmailKeys.set(key, value);
  try { localStorage.setItem(key, value); } catch { /* Keep the in-memory guard for this page session. */ }
}

function clearPendingEmailKey(key: string): void {
  pendingEmailKeys.delete(key);
  try { localStorage.removeItem(key); } catch { /* Ignore unavailable browser storage. */ }
}

class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly data: Record<string, unknown>) {
    super(message);
    this.name = "ApiError";
  }
}

async function api<T>(path: string, token?: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body) headers.set("Content-Type", "application/json");
  if (token) headers.set("Authorization", "Bearer " + token);
  const response = await fetch(API + path, { ...init, headers });
  if (response.status === 204) return undefined as T;
  const parsed = await response.json().catch(() => ({})) as unknown;
  const data = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {};
  if (!response.ok) throw new ApiError(
    typeof data.error === "string" ? data.error : "Request failed (" + response.status + ")",
    response.status,
    data,
  );
  return data as T;
}

export default function App() {
  const [providers, setProviders] = useState<Provider[]>([]);
  const [readiness, setReadiness] = useState<Record<string, boolean>>({});
  const [token, setToken] = useState(() => sessionStorage.getItem("dcc_session") ?? "");
  const [mode, setMode] = useState<"register" | "login">("register");
  const [tenantName, setTenantName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [agents, setAgents] = useState<Agent[]>([]);
  const [agentId, setAgentId] = useState("");
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [accountId, setAccountId] = useState("");
  const [folders, setFolders] = useState<Folder[]>([]);
  const [folderId, setFolderId] = useState("");
  const [senderMode, setSenderMode] = useState<"OFF" | "BLACKLIST" | "WHITELIST">("OFF");
  const [senderIds, setSenderIds] = useState("");
  const [threads, setThreads] = useState<Thread[]>([]);
  const [threadCursor, setThreadCursor] = useState<string | undefined>();
  const [loadingMoreThreads, setLoadingMoreThreads] = useState(false);
  const [threadId, setThreadId] = useState("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [messageCursor, setMessageCursor] = useState<string | undefined>();
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const [to, setTo] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [instagramAccessToken, setInstagramAccessToken] = useState("");
  const [linkedinPostText, setLinkedInPostText] = useState("");
  const [linkedinOrganizationId, setLinkedInOrganizationId] = useState("");
  const [linkedinOrganizationText, setLinkedInOrganizationText] = useState("");
  const [linkedinOrganizationImage, setLinkedInOrganizationImage] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [accountRefreshNonce, setAccountRefreshNonce] = useState(0);

  useEffect(() => {
    Promise.all([
      api<{ providers: Provider[] }>("/api/v1/providers"),
      api<{ providers: Record<string, boolean> }>("/api/v1/providers/readiness"),
    ]).then(([p, r]) => { setProviders(p.providers); setReadiness(r.providers); })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "API unavailable"));
    const query = new URLSearchParams(window.location.search);
    if (query.has("connected")) setNotice(query.get("connected")!.toUpperCase() + " account connected.");
    if (query.has("error")) setError(query.get("error")!);
    if (query.has("connected") || query.has("error")) window.history.replaceState({}, "", window.location.pathname);
  }, []);

  useEffect(() => {
    if (!token) return;
    let live = true;
    api<{ agents: Agent[] }>("/api/v1/agents", token).then((r) => {
      if (!live) return;
      setAgents(r.agents);
      setAgentId((old) => old || r.agents[0]?.id || "");
    }).catch((e: unknown) => {
      if (!live) return;
      sessionStorage.removeItem("dcc_session");
      setToken("");
      setError(e instanceof Error ? e.message : "Session expired");
    });
    return () => { live = false; };
  }, [token]);

  useEffect(() => {
    if (!token || !agentId) return;
    let live = true;
    api<{ accounts: Account[] }>("/api/v1/agents/" + agentId + "/accounts", token).then((r) => {
      if (!live) return;
      setAccounts(r.accounts);
      setAccountId((old) => r.accounts.some((a) => a.id === old && a.status !== "DISCONNECTED") ? old : (r.accounts.find((a) => a.status !== "DISCONNECTED" && (a.provider === "GMAIL" || a.provider === "OUTLOOK")) ?? r.accounts.find((a) => a.status !== "DISCONNECTED"))?.id || "");
    }).catch((e: unknown) => live && setError(e instanceof Error ? e.message : "Could not load accounts"));
    return () => { live = false; };
  }, [token, agentId, notice, accountRefreshNonce]);

  useEffect(() => {
    if (!token || !agentId || !accountId) { setSenderMode("OFF"); setSenderIds(""); return; }
    let live = true;
    api<{ mode: "OFF" | "BLACKLIST" | "WHITELIST"; senderIdentifiers: string[] }>(
      "/api/v1/agents/" + agentId + "/accounts/" + accountId + "/sender-rules", token,
    ).then((rule) => {
      if (!live) return;
      setSenderMode(rule.mode);
      setSenderIds(rule.senderIdentifiers.join("\n"));
    }).catch((e: unknown) => live && setError(e instanceof Error ? e.message : "Could not load sender rules"));
    return () => { live = false; };
  }, [token, agentId, accountId]);

  useEffect(() => {
    if (!token || !agentId || !accountId) { setFolders([]); setFolderId(""); return; }
    const selected = accounts.find((a) => a.id === accountId);
    if (selected && ["WHATSAPP", "INSTAGRAM", "LINKEDIN", "TELEGRAM"].includes(selected.provider)) {
      setFolders([]);
      setFolderId("");
      return;
    }
    let live = true;
    api<{ folders: Folder[] }>("/api/v1/agents/" + agentId + "/email/accounts/" + accountId + "/folders", token)
      .then((r) => {
        if (!live) return;
        setFolders(r.folders);
        setFolderId((old) => r.folders.some((folder) => folder.id === old) ? old : (r.folders.find((folder) => folder.name.toUpperCase() === "INBOX") ?? r.folders[0])?.id ?? "");
      })
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : "Could not load folders"));
    return () => { live = false; };
  }, [token, agentId, accountId, accounts]);

  useEffect(() => {
    if (!token || !agentId || !accountId) { setThreads([]); setThreadCursor(undefined); setMessages([]); setMessageCursor(undefined); return; }
    let live = true;
    const isSocial = ["WHATSAPP", "INSTAGRAM", "LINKEDIN", "TELEGRAM"].includes(accounts.find((a) => a.id === accountId)?.provider ?? "");
    setThreadCursor(undefined);
    const threadPath = isSocial
      ? "/api/v1/agents/" + agentId + "/channels/" + accountId + "/conversations?limit=50"
      : "/api/v1/agents/" + agentId + "/inbox/threads?limit=50";
    api<{ items: Thread[]; nextCursor?: string }>(threadPath, token)
      .then((r) => { if (live) { setThreads(r.items); setThreadCursor(r.nextCursor); setThreadId((old) => r.items.some((t) => t.externalThreadId === old) ? old : r.items[0]?.externalThreadId || ""); } })
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : "Could not load inbox"));
    return () => { live = false; };
  }, [token, agentId, accountId, folderId]);

  useEffect(() => {
    if (!token || !agentId || !accountId || !threadId) { setMessages([]); setMessageCursor(undefined); return; }
    let live = true;
    const isSocial = ["WHATSAPP", "INSTAGRAM", "LINKEDIN", "TELEGRAM"].includes(accounts.find((a) => a.id === accountId)?.provider ?? "");
    setMessageCursor(undefined);
    const messagePath = isSocial
      ? "/api/v1/agents/" + agentId + "/channels/" + accountId + "/conversations/" + encodeURIComponent(threadId) + "/messages?limit=50"
      : "/api/v1/agents/" + agentId + "/email/accounts/" + accountId + "/threads/" + encodeURIComponent(threadId) + "/messages?limit=50";
    api<{ items: Message[]; nextCursor?: string }>(messagePath, token)
      .then((r) => { if (live) { setMessages(r.items); setMessageCursor(r.nextCursor); } })
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : "Could not read messages"));
    return () => { live = false; };
  }, [token, agentId, accountId, threadId]);

  async function loadOlderMessages() {
    if (!token || !agentId || !accountId || !threadId || !messageCursor || loadingOlderMessages) return;
    setLoadingOlderMessages(true);
    setError("");
    const isSocial = ["WHATSAPP", "INSTAGRAM", "LINKEDIN", "TELEGRAM"].includes(
      accounts.find((account) => account.id === accountId)?.provider ?? "",
    );
    const path = isSocial
      ? "/api/v1/agents/" + agentId + "/channels/" + accountId + "/conversations/" + encodeURIComponent(threadId) + "/messages"
      : "/api/v1/agents/" + agentId + "/email/accounts/" + accountId + "/threads/" + encodeURIComponent(threadId) + "/messages";
    try {
      const page = await api<{ items: Message[]; nextCursor?: string }>(
        path + "?limit=50&cursor=" + encodeURIComponent(messageCursor),
        token,
      );
      setMessages((current) => {
        const known = new Set(current.map((message) => message.externalMessageId));
        return [...page.items.filter((message) => !known.has(message.externalMessageId)), ...current];
      });
      setMessageCursor(page.nextCursor);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load older messages");
    } finally {
      setLoadingOlderMessages(false);
    }
  }

  async function loadMoreThreads() {
    if (!token || !agentId || !accountId || !threadCursor || loadingMoreThreads) return;
    const selected = accounts.find((account) => account.id === accountId);
    if (!selected || ["WHATSAPP", "INSTAGRAM", "LINKEDIN", "TELEGRAM"].includes(selected.provider)) return;
    setLoadingMoreThreads(true);
    setError("");
    const path = "/api/v1/agents/" + agentId + "/inbox/threads?limit=50&cursor=" + encodeURIComponent(threadCursor);
    try {
      const page = await api<{ items: Thread[]; nextCursor?: string }>(path, token);
      setThreads((current) => {
        const known = new Set(current.map((thread) => thread.externalThreadId));
        return [...current, ...page.items.filter((thread) => !known.has(thread.externalThreadId))];
      });
      setThreadCursor(page.nextCursor);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load older conversations");
    } finally {
      setLoadingMoreThreads(false);
    }
  }

  async function authenticate(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try {
      const path = mode === "register" ? "/api/v1/auth/register" : "/api/v1/auth/login";
      const payload = mode === "register" ? { tenantName, email, password } : { email, password };
      const result = await api<{ token: string }>(path, undefined, { method: "POST", body: JSON.stringify(payload) });
      sessionStorage.setItem("dcc_session", result.token); setToken(result.token);
      setNotice(mode === "register" ? "Workspace created." : "Signed in.");
    } catch (e) { setError(e instanceof Error ? e.message : "Authentication failed"); }
    finally { setBusy(false); }
  }

  async function saveSenderRules() {
    if (!token || !agentId || !accountId) return;
    setBusy(true); setError("");
    try {
      await api("/api/v1/agents/" + agentId + "/accounts/" + accountId + "/sender-rules", token, {
        method: "PUT",
        body: JSON.stringify({
          mode: senderMode,
          senderIdentifiers: senderIds.split(/\r?\n/).map((value) => value.trim()).filter(Boolean),
        }),
      });
      setNotice("Sender security rules saved.");
    } catch (e) { setError(e instanceof Error ? e.message : "Could not save sender rules"); }
    finally { setBusy(false); }
  }

  async function connect(providerId: string) {
    if (!token || !agentId) return;
    setBusy(true); setError("");
    try {
      const result = await api<{ authorizationUrl: string }>("/api/v1/agents/" + agentId + "/providers/" + providerId + "/connect", token, { method: "POST", body: "{}" });
      window.location.assign(result.authorizationUrl);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not connect account"); setBusy(false); }
  }

  async function connectInstagram(event: FormEvent) {
    event.preventDefault();
    if (!token || !agentId || !instagramAccessToken.trim()) return;
    setBusy(true); setError("");
    try {
      await api("/api/v1/agents/" + agentId + "/providers/instagram/connect", token, {
        method: "POST", body: JSON.stringify({ accessToken: instagramAccessToken.trim() }),
      });
      setInstagramAccessToken("");
      setNotice("Instagram professional account connected.");
    } catch (e) { setError(e instanceof Error ? e.message : "Could not connect Instagram"); }
    finally { setBusy(false); }
  }

  async function publishLinkedInPost(event: FormEvent) {
    event.preventDefault();
    if (!token || !agentId || !accountId || !linkedinPostText.trim()) return;
    setBusy(true); setError("");
    try {
      const result = await api<{ postId: string }>("/api/v1/agents/" + agentId + "/channels/" + accountId + "/linkedin/posts", token, {
        method: "POST", body: JSON.stringify({ text: linkedinPostText.trim() }),
      });
      setLinkedInPostText("");
      setNotice("LinkedIn post published: " + result.postId);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not publish LinkedIn post"); }
    finally { setBusy(false); }
  }

  async function reactToInstagramMessage(messageId: string, action: "react" | "unreact") {
    if (!token || !agentId || !accountId || !threadId) return;
    setBusy(true); setError("");
    try {
      await api(
        "/api/v1/agents/" + agentId + "/providers/instagram/" + accountId +
          "/conversations/" + encodeURIComponent(threadId) + "/messages/" + encodeURIComponent(messageId) + "/reaction",
        token,
        { method: "POST", body: JSON.stringify(action === "react" ? { action, emoji: "❤️" } : { action }) },
      );
      setNotice(action === "react" ? "Instagram heart reaction sent." : "Instagram reaction removed.");
    } catch (e) { setError(e instanceof Error ? e.message : "Could not update Instagram reaction"); }
    finally { setBusy(false); }
  }

  async function publishLinkedInOrganizationPost(event: FormEvent) {
    event.preventDefault();
    if (!token || !agentId || !accountId || !linkedinOrganizationId.trim() || !linkedinOrganizationText.trim()) return;
    if (linkedinOrganizationImage && (
      linkedinOrganizationImage.size > 8 * 1024 * 1024 ||
      !["image/jpeg", "image/png", "image/gif"].includes(linkedinOrganizationImage.type)
    )) {
      setError("Choose a JPEG, PNG, or GIF image no larger than 8 MiB.");
      return;
    }
    setBusy(true); setError("");
    try {
      let imageUrn: string | undefined;
      if (linkedinOrganizationImage) {
        const uploaded = await api<{ imageUrn: string }>(
          "/api/v1/agents/" + agentId + "/channels/" + accountId +
            "/linkedin/organizations/" + encodeURIComponent(linkedinOrganizationId.trim()) + "/media",
          token,
          { method: "POST", body: JSON.stringify({
            imageBase64: await fileToBase64(linkedinOrganizationImage),
            mimeType: linkedinOrganizationImage.type,
          }) },
        );
        imageUrn = uploaded.imageUrn;
      }
      const result = await api<{ postId: string }>(
        "/api/v1/agents/" + agentId + "/channels/" + accountId +
          "/linkedin/organizations/" + encodeURIComponent(linkedinOrganizationId.trim()) + "/posts",
        token,
        { method: "POST", body: JSON.stringify({ text: linkedinOrganizationText.trim(), ...(imageUrn ? { imageUrn } : {}) }) },
      );
      setLinkedInOrganizationText("");
      setLinkedInOrganizationImage(null);
      setNotice("LinkedIn organization post published: " + result.postId);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not publish LinkedIn organization post"); }
    finally { setBusy(false); }
  }

  async function send(event: FormEvent) {
    let emailIdempotencyKey: string | undefined;
    let emailPendingStorageKey: string | undefined;
    let deliveryTrackingPending = false;
    event.preventDefault(); setBusy(true); setError("");
    try {
      const provider = accounts.find((a) => a.id === accountId)?.provider ?? "";
      const isSocial = ["WHATSAPP", "INSTAGRAM", "LINKEDIN", "TELEGRAM"].includes(provider);
      if (isSocial) {
        let payload: Record<string, unknown>;
        if (selectedFile) {
          if (provider !== "WHATSAPP") throw new Error("Workspace file uploads are currently supported for WhatsApp only.");
          if (selectedFile.size === 0 || selectedFile.size > 20 * 1024 * 1024) throw new Error("Choose a file between 1 byte and 20 MB.");
          const extension = selectedFile.name.split(".").pop()?.toLowerCase() ?? "";
          const mimeType = ({
            jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", mp4: "video/mp4", "3gp": "video/3gpp",
            aac: "audio/aac", amr: "audio/amr", mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg",
            pdf: "application/pdf", txt: "text/plain", doc: "application/msword", xls: "application/vnd.ms-excel",
            ppt: "application/vnd.ms-powerpoint", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
          } as Record<string, string>)[extension] ?? selectedFile.type;
          if (!mimeType) throw new Error("This file type is not supported by WhatsApp.");
          const mediaType = mimeType.startsWith("image/") ? "image" : mimeType.startsWith("video/") ? "video" : mimeType.startsWith("audio/") ? "audio" : "document";
          const uploadResponse = await fetch(API + "/api/v1/agents/" + agentId + "/channels/" + accountId + "/media", {
            method: "POST",
            headers: {
              Authorization: "Bearer " + token,
              "Content-Type": "application/octet-stream",
              "X-Media-Type": mimeType,
              "X-File-Name": encodeURIComponent(selectedFile.name),
            },
            body: selectedFile,
          });
          const uploadResult = await uploadResponse.json().catch(() => ({})) as { mediaId?: string; error?: string };
          if (!uploadResponse.ok || !uploadResult.mediaId) throw new Error(uploadResult.error ?? "WhatsApp media upload failed.");
          payload = {
            media: { type: mediaType, mediaId: uploadResult.mediaId, fileName: selectedFile.name, mimeType, ...(body.trim() ? { caption: body.trim() } : {}) },
            idempotencyKey: crypto.randomUUID(),
          };
        } else {
          if (!body.trim()) throw new Error("Write a message or choose a file.");
          payload = { text: body.trim(), idempotencyKey: crypto.randomUUID() };
        }
        await api("/api/v1/agents/" + agentId + "/channels/" + accountId + "/conversations/" + encodeURIComponent(threadId) + "/messages", token, {
          method: "POST",
          body: JSON.stringify(payload),
        });
      } else {
        emailPendingStorageKey = "dcc_pending_email:" + agentId + ":" + accountId;
        const existingPendingKey = getPendingEmailKey(emailPendingStorageKey);
        if (existingPendingKey) {
          const pendingStatus = await api<{ status: string }>(
            "/api/v1/agents/" + agentId + "/email/accounts/" + accountId +
              "/deliveries?idempotencyKey=" + encodeURIComponent(existingPendingKey),
            token,
          );
          if (pendingStatus.status === "SENT") {
            clearPendingEmailKey(emailPendingStorageKey);
            setNotice("This email was already accepted by the provider.");
            setTo(""); setSubject(""); setBody(""); setSelectedFile(null);
            return;
          }
          if (pendingStatus.status !== "FAILED") {
            setNotice("Email delivery status is " + pendingStatus.status + ". Do not submit another send until it is reconciled.");
            return;
          }
          clearPendingEmailKey(emailPendingStorageKey);
        }
        const isReply = messages.length > 0;
        const route = isReply ? "/reply" : "/send";
        if (selectedFile && (selectedFile.size === 0 || selectedFile.size > 3 * 1024 * 1024)) {
          throw new Error("Email attachments must be between 1 byte and 3 MiB.");
        }
        const attachments = selectedFile ? [{
          fileName: selectedFile.name,
          mimeType: selectedFile.type || "application/octet-stream",
          contentBase64: await fileToBase64(selectedFile),
        }] : undefined;
        emailIdempotencyKey = crypto.randomUUID();
        const payload = {
          to: to.split(",").map((address) => ({ address: address.trim() })).filter((x) => x.address),
          subject, textBody: body, threadId, idempotencyKey: emailIdempotencyKey,
          ...(attachments ? { attachments } : {}),
          ...(isReply ? { inReplyTo: messages[messages.length - 1]!.externalMessageId } : {}),
        };
        const sendResult = await api<{ trackingPending?: boolean }>(
          "/api/v1/agents/" + agentId + "/email/accounts/" + accountId + route,
          token,
          { method: "POST", body: JSON.stringify(payload) },
        );
        if (sendResult.trackingPending) {
          deliveryTrackingPending = true;
          savePendingEmailKey(emailPendingStorageKey!, emailIdempotencyKey);
          setNotice("The provider accepted this email, but delivery tracking is pending. Do not send it again.");
        }
      }
      if (!deliveryTrackingPending) {
        if (emailPendingStorageKey) clearPendingEmailKey(emailPendingStorageKey);
        setNotice(selectedFile ? (isSocial ? "WhatsApp media submitted to provider." : "Email attachment submitted to provider.") : "Message submitted to provider.");
      }
      setTo(""); setSubject(""); setBody(""); setSelectedFile(null);
    } catch (e) {
      const ambiguousSend = !(e instanceof ApiError) ||
        e.data.deliveryStatus === "UNKNOWN" ||
        e.status === 409 ||
        (e.status >= 500 && e.data.deliveryStatus !== "FAILED");
      if (emailIdempotencyKey && emailPendingStorageKey && ambiguousSend && token) {
        savePendingEmailKey(emailPendingStorageKey, emailIdempotencyKey);
        try {
          const status = await api<{ status: string }>(
            "/api/v1/agents/" + agentId + "/email/accounts/" + accountId +
              "/deliveries?idempotencyKey=" + encodeURIComponent(emailIdempotencyKey),
            token,
          );
          if (status.status === "SENT") {
            localStorage.removeItem(emailPendingStorageKey);
            setNotice("Email delivery confirmed as sent.");
            setTo(""); setSubject(""); setBody(""); setSelectedFile(null);
          } else if (status.status === "FAILED") {
            localStorage.removeItem(emailPendingStorageKey);
            setNotice("The provider rejected this email. You can correct the issue and retry.");
          } else {
            setNotice("Email delivery status: " + status.status + ". Do not resend this email while its outcome is uncertain.");
          }
          setError("");
        } catch (statusError) {
          if (statusError instanceof ApiError && statusError.status === 404) {
            localStorage.removeItem(emailPendingStorageKey);
            setError("The send was not reserved by the API. You can retry.");
          } else {
            setError("Email delivery outcome is uncertain. Keep the same idempotency key and do not send a duplicate.");
          }
        }
      } else {
        if (emailPendingStorageKey && e instanceof ApiError && e.data.deliveryStatus === "FAILED") {
          localStorage.removeItem(emailPendingStorageKey);
        }
        setError(e instanceof Error ? e.message : "Could not send email");
      }
    } finally { setBusy(false); }
  }

  async function disconnectAccount(account: Account) {
    if (!token || !agentId) return;
    const label = account.emailAddress || account.displayName || account.externalAccountId;
    if (!window.confirm(`Disconnect ${label}? Stored credentials will be deleted. You may also need to revoke this app's access with the provider.`)) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api(
        "/api/v1/agents/" + agentId + "/accounts/" + account.id,
        token,
        { method: "DELETE" },
      );
      if (accountId === account.id) {
        setAccountId("");
        setThreadId("");
      }
      setNotice(account.provider + " account disconnected. Stored credentials were deleted; revoke provider-side app access separately if required.");
      setAccountRefreshNonce((value) => value + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not disconnect account");
    } finally {
      setBusy(false);
    }
  }

  function logout() {
    if (token) void api("/api/v1/auth/logout", token, { method: "POST" }).catch(() => undefined);
    sessionStorage.removeItem("dcc_session"); setToken(""); setAgents([]); setAccounts([]); setThreads([]); setMessages([]);
  }

  const messaging = providers.filter((p) => p.family === "messaging");
  const emailProviders = providers.filter((p) => p.family === "email");

  return <main className="shell">
    <header className="topbar">
      <div className="brand-mark">DC</div>
      <div><p className="eyebrow">COMMUNICATIONS WORKSPACE</p><h1>Different Channel Connect</h1></div>
      <span className="capacity">4+ accounts / provider</span>
      {token && <button className="secondary-button" onClick={logout}>Sign out</button>}
    </header>
    <section className="intro"><p className="eyebrow">AGENT CHANNELS</p><h2>All your conversations, in one place.</h2><p>Connect messaging and email providers to an agent, then view, read, and send from the correct account.</p></section>
    {error && <div className="notice error">{error}</div>}
    {notice && <div className="notice success">{notice}</div>}
    {!token && <section className="auth-panel">
      <div className="section-heading"><div><p className="eyebrow">YOUR WORKSPACE</p><h3>{mode === "register" ? "Create an account" : "Welcome back"}</h3></div></div>
      <form className="auth-form" onSubmit={authenticate}>
        {mode === "register" && <label>Workspace name<input required minLength={2} value={tenantName} onChange={(e) => setTenantName(e.target.value)} placeholder="My team" /></label>}
        <label>Email address<input required type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" /></label>
        <label>Password<input required minLength={mode === "register" ? 12 : 1} type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={mode === "register" ? "At least 12 characters" : "Your password"} /></label>
        <button className="primary-button" disabled={busy}>{busy ? "Please wait…" : mode === "register" ? "Create workspace" : "Sign in"}</button>
      </form>
      <button className="link-button" onClick={() => setMode(mode === "register" ? "login" : "register")}>{mode === "register" ? "Already registered? Sign in" : "New here? Create a workspace"}</button>
    </section>}
    {token && <>
      <section className="workspace-panel">
        <div className="section-heading"><div><p className="eyebrow">AGENT WORKSPACE</p><h3>Connected accounts</h3></div><span>{accounts.length} accounts</span></div>
        <label className="agent-picker">Active agent<select value={agentId} onChange={(e) => { setAgentId(e.target.value); setAccountId(""); setThreadId(""); }}>{agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
        <div className="account-list">{accounts.map((a) => <div key={a.id} className="account-row"><button type="button" disabled={busy || a.status === "DISCONNECTED"} className={"account-chip " + (accountId === a.id ? "active" : "")} onClick={() => { setAccountId(a.id); setSelectedFile(null); }}><strong>{a.emailAddress || a.displayName || a.externalAccountId}</strong><span>{a.provider} · {a.status}</span></button>{a.status !== "DISCONNECTED" && <button type="button" className="disconnect-button" disabled={busy} onClick={() => void disconnectAccount(a)}>Disconnect</button>}</div>)}{!accounts.length && <p className="muted">No accounts connected yet.</p>}</div>
        {accountId && !["GMAIL", "OUTLOOK"].includes(accounts.find((a) => a.id === accountId)?.provider ?? "") && <div className="sender-rules">
          <h4>Sender security</h4>
          <label>Policy<select value={senderMode} onChange={(e) => setSenderMode(e.target.value as "OFF" | "BLACKLIST" | "WHITELIST")}><option value="OFF">Off — allow all senders</option><option value="BLACKLIST">Blacklist — block listed senders</option><option value="WHITELIST">Whitelist — allow only listed senders</option></select></label>
          <label>Sender identifiers, one per line<textarea rows={3} value={senderIds} onChange={(e) => setSenderIds(e.target.value)} placeholder="Phone numbers, usernames, profile IDs or email addresses" /></label>
          <button className="secondary-button" disabled={busy} onClick={saveSenderRules}>Save sender rules</button>
        </div>}
      </section>
      <section className="section"><div className="section-heading"><div><p className="eyebrow">MESSAGING</p><h3>Social and chat channels</h3></div><span>{messaging.length} providers</span></div><div className="provider-grid">{messaging.map((p) => <ProviderCard key={p.id} provider={p} ready={readiness[p.id] ?? false} onConnect={() => connect(p.id)} busy={busy} />)}</div>{messaging.some((p) => p.id === "instagram") && <form className="compose-form provider-connect-form" onSubmit={connectInstagram}><h4>Connect Instagram professional account</h4><p className="muted">Paste an Instagram Login access token with instagram_business_basic and instagram_business_manage_messages permissions. The token is encrypted before storage.</p><input type="password" autoComplete="off" value={instagramAccessToken} onChange={(e) => setInstagramAccessToken(e.target.value)} placeholder="Instagram access token" required /><button className="primary-button" disabled={busy || !readiness.instagram || !instagramAccessToken.trim()}>{busy ? "Connecting…" : "Verify and connect Instagram"}</button></form>}{messaging.some((p) => p.id === "linkedin") && <p className="muted small">LinkedIn connects through its secure OAuth consent screen. Member and organization publishing are supported when LinkedIn grants the required permissions and the member has an eligible organization Page role; inbox DMs are not available through the public API.</p>}</section>
      <section className="section"><div className="section-heading"><div><p className="eyebrow">EMAIL</p><h3>Email accounts</h3></div><span>{emailProviders.length} providers</span></div><div className="provider-grid">{emailProviders.map((p) => <ProviderCard key={p.id} provider={p} ready={p.id === "imap_smtp" ? Boolean(readiness.imap_smtp_native || readiness.imap_smtp_unipile) : (readiness[p.id] ?? false)} onConnect={() => connect(p.id)} busy={busy} />)}</div>
        {emailProviders.some((p) => p.id === "imap_smtp") && <NativeImapConnectForm
          agentId={agentId}
          token={token}
          ready={readiness.imap_smtp_native ?? false}
          onConnected={(connectedAccountId) => { setAccountId(connectedAccountId); setNotice("Native IMAP/SMTP mailbox connected."); setAccountRefreshNonce((value) => value + 1); }}
        />}
      </section>
      {accountId && <section className="inbox-panel">
        <div className="section-heading"><div><p className="eyebrow">UNIFIED EMAIL</p><h3>Inbox · {["GMAIL", "OUTLOOK", "IMAP_SMTP"].includes(accounts.find((a) => a.id === accountId)?.provider ?? "") ? "All connected email accounts" : (accounts.find((a) => a.id === accountId)?.emailAddress || "Channel inbox")}</h3></div><span>{threads.length} conversations</span></div>{accounts.find((a) => a.id === accountId)?.provider === "LINKEDIN" && <form className="compose-form" onSubmit={publishLinkedInPost}><h4>Publish a LinkedIn member post</h4><p className="muted">Text-only post to the connected member profile. This does not send DMs.</p>{accounts.find((a) => a.id === accountId)?.status === "RECONNECT_REQUIRED" && <div className="notice warning" role="status"><p>LinkedIn authorization needs renewal. Reconnect your member account to publish again.</p><button type="button" className="connect-button" disabled={busy || !readiness.linkedin} onClick={() => connect("linkedin")}>Reconnect LinkedIn</button></div>}<textarea rows={4} maxLength={3000} value={linkedinPostText} onChange={(e) => setLinkedInPostText(e.target.value)} placeholder="Write a public LinkedIn post…" required /><button className="primary-button" disabled={busy || !linkedinPostText.trim() || accounts.find((a) => a.id === accountId)?.status === "RECONNECT_REQUIRED"}>{busy ? "Publishing…" : "Publish post"}</button></form>}
        {accounts.find((a) => a.id === accountId)?.provider === "LINKEDIN" && <form className="compose-form" onSubmit={publishLinkedInOrganizationPost}><h4>Publish a LinkedIn organization post</h4><p className="muted">Requires the w_organization_social permission, LinkedIn app approval, and an eligible role on the organization Page. You can publish text or one JPEG, PNG, or GIF image (8 MiB max).</p><input value={linkedinOrganizationId} onChange={(e) => setLinkedInOrganizationId(e.target.value)} placeholder="LinkedIn organization ID" inputMode="numeric" pattern="[0-9]+" required /><textarea rows={4} maxLength={3000} value={linkedinOrganizationText} onChange={(e) => setLinkedInOrganizationText(e.target.value)} placeholder="Write an organization announcement…" required /><label className="file-picker">Organization image (optional)<input type="file" accept="image/jpeg,image/png,image/gif" onChange={(e) => setLinkedInOrganizationImage(e.target.files?.[0] ?? null)} disabled={busy} />{linkedinOrganizationImage && <span>{linkedinOrganizationImage.name} · {(linkedinOrganizationImage.size / (1024 * 1024)).toFixed(2)} MB <button type="button" className="link-button" onClick={() => setLinkedInOrganizationImage(null)}>Remove</button></span>}</label><button className="primary-button" disabled={busy || !linkedinOrganizationId.trim() || !linkedinOrganizationText.trim() || accounts.find((a) => a.id === accountId)?.status === "RECONNECT_REQUIRED"}>{busy ? "Publishing…" : "Publish organization post"}</button></form>}
        {folders.length > 0 && !["GMAIL", "OUTLOOK", "IMAP_SMTP"].includes(accounts.find((a) => a.id === accountId)?.provider ?? "") && <label className="folder-picker">Folder<select value={folderId} onChange={(e) => { setFolderId(e.target.value); setThreadId(""); }} >{folders.map((folder) => <option key={folder.id} value={folder.id}>{folder.name}</option>)}</select></label>}
        <div className="inbox-layout">
          <div className="thread-list">{threads.map((t) => <button key={(t.accountId ?? accountId) + ":" + t.externalThreadId} className={"thread-item " + (threadId === t.externalThreadId && (t.accountId ?? accountId) === accountId ? "active" : "")} onClick={() => { if (t.accountId && t.accountId !== accountId) setAccountId(t.accountId); setThreadId(t.externalThreadId); }}><strong>{t.subject || "(No subject)"}</strong><span>{t.participants?.map((p) => p.name || p.displayName || p.address || p.externalId).join(", ")}</span>{t.accountAddress && <small>{t.accountAddress}</small>}{t.lastMessageAt && <small>{new Date(t.lastMessageAt).toLocaleString()}</small>}</button>)}{!threads.length && <p className="muted">No conversations in this mailbox.</p>}{threadCursor && <button type="button" className="secondary-button" disabled={loadingMoreThreads} onClick={loadMoreThreads}>{loadingMoreThreads ? "Loading…" : "Load older conversations"}</button>}</div>
          <div className="message-view">
            {messageCursor && <button type="button" className="secondary-button" disabled={loadingOlderMessages} onClick={loadOlderMessages}>{loadingOlderMessages ? "Loading…" : "Load older messages"}</button>}
            {messages.map((m) => <article key={m.externalMessageId} className={"message-card " + m.direction.toLowerCase()}><div className="message-meta"><strong>{m.sender?.displayName || m.sender?.address || m.sender?.externalId || m.direction}</strong><span>{(m.sentAt ?? m.receivedAt) ? new Date(m.sentAt ?? m.receivedAt!).toLocaleString() : ""}</span></div>{m.subject && <h4>{m.subject}</h4>}<p>{m.textBody || m.htmlBody?.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim() || (m.attachments?.length ? "" : "(No text body)")}</p>{m.metadata?.instagramReactions && m.metadata.instagramReactions.length > 0 && <div className="message-reactions" aria-label="Instagram reactions">{m.metadata.instagramReactions.map((reaction) => <span key={reaction.senderId}>{reaction.emoji || reaction.reaction || "❤️"}</span>)}</div>}{accounts.find((a) => a.id === accountId)?.provider === "INSTAGRAM" && m.direction === "INBOUND" && <div className="message-actions"><button type="button" className="secondary-button" disabled={busy} onClick={() => reactToInstagramMessage(m.externalMessageId, "react")}>React ❤️</button><button type="button" className="secondary-button" disabled={busy} onClick={() => reactToInstagramMessage(m.externalMessageId, "unreact")}>Remove reaction</button></div>}{m.attachments?.map((attachment, index) => <AttachmentPreview
              key={m.externalMessageId + "-" + index}
              attachment={attachment}
              token={token}
              agentId={agentId}
              accountId={accountId}
              messageId={m.externalMessageId}
              isEmail={!["WHATSAPP", "INSTAGRAM", "LINKEDIN", "TELEGRAM"].includes(accounts.find((a) => a.id === accountId)?.provider ?? "")}
            />)}</article>)}
            {threadId && <form className="compose-form" onSubmit={send}><h4>Send a message</h4>{!["WHATSAPP", "INSTAGRAM", "LINKEDIN", "TELEGRAM"].includes(accounts.find((a) => a.id === accountId)?.provider ?? "") && <><input value={to} onChange={(e) => setTo(e.target.value)} placeholder="Recipient email (comma-separated)" required /><input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Subject" required /></>}<textarea value={body} onChange={(e) => setBody(e.target.value)} placeholder={selectedFile ? "Optional media caption…" : "Write your message…"} rows={4} required={!selectedFile} /><label className="file-picker">Attach a file<input type="file" accept=".jpg,.jpeg,.png,.mp4,.3gp,.aac,.amr,.mp3,.m4a,.ogg,.pdf,.txt,.doc,.xls,.ppt,.docx,.xlsx,.pptx" disabled={busy || !["WHATSAPP", "GMAIL", "OUTLOOK", "IMAP_SMTP"].includes(accounts.find((a) => a.id === accountId)?.provider ?? "")} onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)} />{selectedFile && <span>{selectedFile.name} · {(selectedFile.size / (1024 * 1024)).toFixed(2)} MB <button type="button" className="link-button" onClick={() => setSelectedFile(null)}>Remove</button></span>}<small className="muted">Email: up to 3 MiB per file. WhatsApp: up to 20 MB.</small></label><button className="primary-button" disabled={busy || (!body.trim() && !selectedFile)}>{busy ? "Sending…" : selectedFile ? "Upload and send file" : accounts.find((a) => a.id === accountId)?.provider === "WHATSAPP" ? "Send message" : "Send email"}</button></form>}
          </div>
        </div>
      </section>}
    </>}
    {!providers.length && <div className="notice">Loading provider configuration…</div>}
    <footer><p>Readiness checks configuration only. Live provider authentication requires your OAuth app credentials and callback configuration.</p><p>Early implementation: social channels, background sync, attachments and production hardening remain in progress.</p></footer>
  </main>;
}


function NativeImapConnectForm({
  agentId, token, ready, onConnected,
}: {
  agentId: string;
  token: string;
  ready: boolean;
  onConnected: (accountId: string) => void;
}) {
  const [emailAddress, setEmailAddress] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [imapHost, setImapHost] = useState("");
  const [imapPort, setImapPort] = useState<993 | 143>(993);
  const [imapUsername, setImapUsername] = useState("");
  const [imapPassword, setImapPassword] = useState("");
  const [smtpHost, setSmtpHost] = useState("");
  const [smtpPort, setSmtpPort] = useState<465 | 587>(587);
  const [smtpUsername, setSmtpUsername] = useState("");
  const [smtpPassword, setSmtpPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = await api<{ accountId: string }>("/api/v1/agents/" + agentId + "/providers/imap_smtp/connect-native", token, {
        method: "POST",
        body: JSON.stringify({
          emailAddress,
          displayName,
          imap: { host: imapHost, port: imapPort, secure: imapPort === 993, username: imapUsername, password: imapPassword },
          smtp: { host: smtpHost, port: smtpPort, secure: smtpPort === 465, username: smtpUsername, password: smtpPassword },
        }),
      });
      setImapPassword("");
      setSmtpPassword("");
      onConnected(result.accountId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not connect mailbox");
    } finally {
      setBusy(false);
    }
  }

  return <form className="compose-form provider-connect-form" onSubmit={submit}>
    <h4>Connect a mailbox directly (no Unipile)</h4>
    <p className="muted">Use your mail provider's IMAP and SMTP server settings. Credentials are encrypted before storage; both connections are verified before the mailbox is added.</p>
    {error && <div className="notice error">{error}</div>}
    <label>Email address<input type="email" required value={emailAddress} onChange={(e) => setEmailAddress(e.target.value)} placeholder="you@example.com" /></label>
    <label>Display name<input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="Optional mailbox name" /></label>
    <div className="native-mail-grid">
      <div>
        <h5>IMAP incoming mail</h5>
        <label>IMAP host<input required value={imapHost} onChange={(e) => setImapHost(e.target.value)} placeholder="imap.example.com" /></label>
        <label>Port<select value={imapPort} onChange={(e) => setImapPort(Number(e.target.value) as 993 | 143)}><option value={993}>993 · TLS</option><option value={143}>143 · STARTTLS</option></select></label>
        <label>Username<input required autoComplete="username" value={imapUsername} onChange={(e) => setImapUsername(e.target.value)} /></label>
        <label>Password / app password<input required type="password" autoComplete="new-password" value={imapPassword} onChange={(e) => setImapPassword(e.target.value)} /></label>
      </div>
      <div>
        <h5>SMTP outgoing mail</h5>
        <label>SMTP host<input required value={smtpHost} onChange={(e) => setSmtpHost(e.target.value)} placeholder="smtp.example.com" /></label>
        <label>Port<select value={smtpPort} onChange={(e) => setSmtpPort(Number(e.target.value) as 465 | 587)}><option value={465}>465 · TLS</option><option value={587}>587 · STARTTLS</option></select></label>
        <label>Username<input required autoComplete="username" value={smtpUsername} onChange={(e) => setSmtpUsername(e.target.value)} /></label>
        <label>Password / app password<input required type="password" autoComplete="new-password" value={smtpPassword} onChange={(e) => setSmtpPassword(e.target.value)} /></label>
      </div>
    </div>
    <button className="primary-button" disabled={!ready || busy || !agentId}>{busy ? "Verifying mail servers…" : "Verify and connect mailbox"}</button>
    {!ready && <small className="muted">Set TOKEN_ENCRYPTION_KEY on the API to enable encrypted native mailbox credentials.</small>}
  </form>;
}

function AttachmentPreview({ attachment, token, agentId, accountId, messageId, isEmail }: {
  attachment: NonNullable<Message["attachments"]>[number];
  token: string;
  agentId: string;
  accountId: string;
  messageId: string;
  isEmail: boolean;
}) {
  const [source, setSource] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    let objectUrl = "";
    const controller = new AbortController();
    setSource("");
    setFailed(false);
    // Do not automatically contact arbitrary provider-supplied HTTPS URLs while rendering
    // an inbox message. External attachments are exposed as an explicit user-click link below.
    const download = attachment.url && !/^https:\/\//i.test(attachment.url)
      ? fetch(API + attachment.url, { headers: { Authorization: "Bearer " + token }, signal: controller.signal }).then(async (response) => {
          if (!response.ok) throw new Error("Attachment could not be loaded");
          return response.blob();
        })
      : isEmail && attachment.providerFileId
        ? fetch(
            API + "/api/v1/agents/" + agentId + "/email/accounts/" + accountId +
              "/messages/" + encodeURIComponent(messageId) + "/attachments/" + encodeURIComponent(attachment.providerFileId),
            { headers: { Authorization: "Bearer " + token }, signal: controller.signal },
          ).then(async (response) => {
            if (!response.ok) throw new Error("Attachment could not be loaded");
            const result = await response.json() as { contentBase64: string };
            const binary = atob(result.contentBase64);
            const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
            return new Blob([bytes], { type: attachment.mimeType || "application/octet-stream" });
          })
        : undefined;
    if (!download) return () => {
      live = false;
      controller.abort();
    };
    download.then((blob) => {
      if (!live) return;
      objectUrl = URL.createObjectURL(blob);
      setSource(objectUrl);
    }).catch(() => live && setFailed(true));
    return () => {
      live = false;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attachment.url, attachment.providerFileId, attachment.mimeType, token, agentId, accountId, messageId, isEmail]);
  const mime = attachment.mimeType ?? "";
  return <div className="message-attachment">
    {mime.startsWith("image/") && source && <img src={source} alt={attachment.fileName} />}
    {mime.startsWith("video/") && source && <video src={source} controls />}
    {mime.startsWith("audio/") && source && <audio src={source} controls />}
    <div className="attachment-details">
      <span>{attachment.fileName}</span>
      {attachment.byteSize !== undefined && <small>{(attachment.byteSize / (1024 * 1024)).toFixed(2)} MB</small>}
      {source && <a href={source} download={attachment.fileName}>Download file</a>}
      {attachment.url && /^https:\/\//i.test(attachment.url) && <a href={attachment.url} target="_blank" rel="noopener noreferrer">Open external attachment</a>}
      {failed && <small>Attachment unavailable</small>}
      {!attachment.url && attachment.providerFileId && !isEmail && <small>Stored with provider</small>}
    </div>
  </div>;
}

function ProviderCard({ provider, ready, onConnect, busy }: { provider: Provider; ready: boolean; onConnect: () => void; busy: boolean }) {
  const symbols: Record<string, string> = { whatsapp: "WA", instagram: "IG", linkedin: "in", telegram: "TG", gmail: "G", outlook: "O", imap_smtp: "@" };
  const available = ["gmail", "outlook", "imap_smtp", "whatsapp", "instagram", "linkedin", "telegram"].includes(provider.id);
  return <article className="provider-card">
    <div className="provider-head"><div className="provider-icon">{symbols[provider.id] || "CH"}</div><div className="provider-status"><span className={ready ? "dot ready" : "dot"} />{ready ? "Configured" : "Setup needed"}</div></div>
    <h4>{provider.label}</h4><p className="provider-description">{provider.id === "linkedin" ? "Connect a member profile and publish text posts. LinkedIn does not offer public inbox messaging access." : provider.family === "email" ? "Read inboxes, manage threads, and send email." : "View conversations, read messages, and send replies."}</p>
    <div className="capabilities">{provider.capabilities.filter((c) => ["read_messages", "send_messages", "search", "attachments"].includes(c)).map((c) => <span key={c}>{c.replace(/_/g, " ")}</span>)}</div>
    <div className="provider-foot"><span>Minimum supported</span><strong>{provider.minimumAccountsPerAgent} accounts / agent</strong></div>
    {provider.id === "instagram" || provider.id === "linkedin" ? <p className="muted small">{provider.id === "linkedin" ? "Connect securely through LinkedIn OAuth." : "Use the native provider token form below."}</p> : provider.id === "imap_smtp" ? <p className="muted small">Use the direct IMAP/SMTP form below. Legacy Unipile accounts remain supported.</p> : available ? <button className="connect-button" disabled={!ready || busy} onClick={onConnect}>{ready ? "Connect account" : "Configure OAuth first"}</button> : <p className="muted small">Connection flow not yet available</p>}
  </article>;
}
