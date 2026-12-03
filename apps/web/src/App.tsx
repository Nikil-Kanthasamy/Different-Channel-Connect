import { FormEvent, useEffect, useState } from "react";

type Provider = { id: string; label: string; family: "messaging" | "email"; minimumAccountsPerAgent: number; capabilities: string[] };
type Account = { id: string; provider: string; externalAccountId: string; emailAddress?: string; displayName?: string; status: string };
type Folder = { id: string; name: string };
type Agent = { id: string; name: string };
type Thread = { externalThreadId: string; subject?: string; participants?: Array<{ name?: string; address?: string; displayName?: string; externalId?: string }>; lastMessageAt?: string };
type Message = { externalMessageId: string; direction: string; sender?: { externalId?: string; displayName?: string; address?: string }; subject?: string; textBody?: string; htmlBody?: string; sentAt?: string };
const API = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:4101";

async function api<T>(path: string, token?: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body) headers.set("Content-Type", "application/json");
  if (token) headers.set("Authorization", "Bearer " + token);
  const response = await fetch(API + path, { ...init, headers });
  if (response.status === 204) return undefined as T;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? "Request failed (" + response.status + ")");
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
  const [threadId, setThreadId] = useState("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [to, setTo] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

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
      setAccountId((old) => r.accounts.some((a) => a.id === old) ? old : (r.accounts.find((a) => a.provider === "GMAIL" || a.provider === "OUTLOOK") ?? r.accounts[0])?.id || "");
    }).catch((e: unknown) => live && setError(e instanceof Error ? e.message : "Could not load accounts"));
    return () => { live = false; };
  }, [token, agentId, notice]);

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
    if (!token || !agentId || !accountId) { setThreads([]); setMessages([]); return; }
    let live = true;
    const isSocial = ["WHATSAPP", "INSTAGRAM", "LINKEDIN", "TELEGRAM"].includes(accounts.find((a) => a.id === accountId)?.provider ?? "");
    const threadPath = isSocial
      ? "/api/v1/agents/" + agentId + "/channels/" + accountId + "/conversations?limit=50"
      : "/api/v1/agents/" + agentId + "/email/accounts/" + accountId + "/threads?folderId=" + encodeURIComponent(folderId || "INBOX") + "&limit=50";
    api<{ items: Thread[] }>(threadPath, token)
      .then((r) => { if (live) { setThreads(r.items); setThreadId((old) => r.items.some((t) => t.externalThreadId === old) ? old : r.items[0]?.externalThreadId || ""); } })
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : "Could not load inbox"));
    return () => { live = false; };
  }, [token, agentId, accountId, folderId]);

  useEffect(() => {
    if (!token || !agentId || !accountId || !threadId) { setMessages([]); return; }
    let live = true;
    const isSocial = ["WHATSAPP", "INSTAGRAM", "LINKEDIN", "TELEGRAM"].includes(accounts.find((a) => a.id === accountId)?.provider ?? "");
    const messagePath = isSocial
      ? "/api/v1/agents/" + agentId + "/channels/" + accountId + "/conversations/" + encodeURIComponent(threadId) + "/messages"
      : "/api/v1/agents/" + agentId + "/email/accounts/" + accountId + "/threads/" + encodeURIComponent(threadId) + "/messages";
    api<{ items: Message[] }>(messagePath, token)
      .then((r) => live && setMessages(r.items))
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : "Could not read messages"));
    return () => { live = false; };
  }, [token, agentId, accountId, threadId]);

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

  async function send(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try {
      const isSocial = ["WHATSAPP", "INSTAGRAM", "LINKEDIN", "TELEGRAM"].includes(accounts.find((a) => a.id === accountId)?.provider ?? "");
      if (isSocial) {
        await api("/api/v1/agents/" + agentId + "/channels/" + accountId + "/conversations/" + encodeURIComponent(threadId) + "/messages", token, {
          method: "POST",
          body: JSON.stringify({ text: body, idempotencyKey: crypto.randomUUID() }),
        });
      } else {
        const isReply = messages.length > 0;
        const route = isReply ? "/reply" : "/send";
        const payload = {
          to: to.split(",").map((address) => ({ address: address.trim() })).filter((x) => x.address),
          subject, textBody: body, threadId, idempotencyKey: crypto.randomUUID(),
          ...(isReply ? { inReplyTo: messages[messages.length - 1]!.externalMessageId } : {}),
        };
        await api("/api/v1/agents/" + agentId + "/email/accounts/" + accountId + route, token, {
          method: "POST", body: JSON.stringify(payload),
        });
      }
      setNotice("Email submitted to provider."); setTo(""); setSubject(""); setBody("");
    } catch (e) { setError(e instanceof Error ? e.message : "Could not send email"); }
    finally { setBusy(false); }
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
        <div className="account-list">{accounts.map((a) => <button key={a.id} className={"account-chip " + (accountId === a.id ? "active" : "")} onClick={() => setAccountId(a.id)}><strong>{a.emailAddress || a.displayName || a.externalAccountId}</strong><span>{a.provider} · {a.status}</span></button>)}{!accounts.length && <p className="muted">No accounts connected yet.</p>}</div>
        {accountId && !["GMAIL", "OUTLOOK"].includes(accounts.find((a) => a.id === accountId)?.provider ?? "") && <div className="sender-rules">
          <h4>Sender security</h4>
          <label>Policy<select value={senderMode} onChange={(e) => setSenderMode(e.target.value as "OFF" | "BLACKLIST" | "WHITELIST")}><option value="OFF">Off — allow all senders</option><option value="BLACKLIST">Blacklist — block listed senders</option><option value="WHITELIST">Whitelist — allow only listed senders</option></select></label>
          <label>Sender identifiers, one per line<textarea rows={3} value={senderIds} onChange={(e) => setSenderIds(e.target.value)} placeholder="Phone numbers, usernames, profile IDs or email addresses" /></label>
          <button className="secondary-button" disabled={busy} onClick={saveSenderRules}>Save sender rules</button>
        </div>}
      </section>
      <section className="section"><div className="section-heading"><div><p className="eyebrow">MESSAGING</p><h3>Social and chat channels</h3></div><span>{messaging.length} providers</span></div><div className="provider-grid">{messaging.map((p) => <ProviderCard key={p.id} provider={p} ready={readiness[p.id] ?? false} onConnect={() => connect(p.id)} busy={busy} />)}</div></section>
      <section className="section"><div className="section-heading"><div><p className="eyebrow">EMAIL</p><h3>Email accounts</h3></div><span>{emailProviders.length} providers</span></div><div className="provider-grid">{emailProviders.map((p) => <ProviderCard key={p.id} provider={p} ready={readiness[p.id] ?? false} onConnect={() => connect(p.id)} busy={busy} />)}</div></section>
      {accountId && <section className="inbox-panel">
        <div className="section-heading"><div><p className="eyebrow">UNIFIED EMAIL</p><h3>Inbox · {accounts.find((a) => a.id === accountId)?.emailAddress}</h3></div><span>{threads.length} conversations</span></div>
        {folders.length > 0 && <label className="folder-picker">Folder<select value={folderId} onChange={(e) => { setFolderId(e.target.value); setThreadId(""); }} >{folders.map((folder) => <option key={folder.id} value={folder.id}>{folder.name}</option>)}</select></label>}
        <div className="inbox-layout">
          <div className="thread-list">{threads.map((t) => <button key={t.externalThreadId} className={"thread-item " + (threadId === t.externalThreadId ? "active" : "")} onClick={() => setThreadId(t.externalThreadId)}><strong>{t.subject || "(No subject)"}</strong><span>{t.participants?.map((p) => p.name || p.displayName || p.address || p.externalId).join(", ")}</span>{t.lastMessageAt && <small>{new Date(t.lastMessageAt).toLocaleString()}</small>}</button>)}{!threads.length && <p className="muted">No conversations in this mailbox.</p>}</div>
          <div className="message-view">
            {messages.map((m) => <article key={m.externalMessageId} className={"message-card " + m.direction.toLowerCase()}><div className="message-meta"><strong>{m.sender?.displayName || m.sender?.address || m.sender?.externalId || m.direction}</strong><span>{m.sentAt ? new Date(m.sentAt).toLocaleString() : ""}</span></div>{m.subject && <h4>{m.subject}</h4>}<p>{m.textBody || m.htmlBody?.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim() || "(No text body)"}</p></article>)}
            {threadId && <form className="compose-form" onSubmit={send}><h4>Send a message</h4>{!["WHATSAPP", "INSTAGRAM", "LINKEDIN", "TELEGRAM"].includes(accounts.find((a) => a.id === accountId)?.provider ?? "") && <><input value={to} onChange={(e) => setTo(e.target.value)} placeholder="Recipient email (comma-separated)" required /><input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Subject" required /></>}<textarea value={body} onChange={(e) => setBody(e.target.value)} placeholder="Write your message…" rows={4} required /><button className="primary-button" disabled={busy}>{busy ? "Sending…" : "Send email"}</button></form>}
          </div>
        </div>
      </section>}
    </>}
    {!providers.length && <div className="notice">Loading provider configuration…</div>}
    <footer><p>Readiness checks configuration only. Live provider authentication requires your OAuth app credentials and callback configuration.</p><p>Early implementation: social channels, background sync, attachments and production hardening remain in progress.</p></footer>
  </main>;
}

function ProviderCard({ provider, ready, onConnect, busy }: { provider: Provider; ready: boolean; onConnect: () => void; busy: boolean }) {
  const symbols: Record<string, string> = { whatsapp: "WA", instagram: "IG", linkedin: "in", telegram: "TG", gmail: "G", outlook: "O", imap_smtp: "@" };
  const available = ["gmail", "outlook", "imap_smtp", "whatsapp", "instagram", "linkedin", "telegram"].includes(provider.id);
  return <article className="provider-card">
    <div className="provider-head"><div className="provider-icon">{symbols[provider.id] || "CH"}</div><div className="provider-status"><span className={ready ? "dot ready" : "dot"} />{ready ? "Configured" : "Setup needed"}</div></div>
    <h4>{provider.label}</h4><p className="provider-description">{provider.family === "email" ? "Read inboxes, manage threads, and send email." : "View conversations, read messages, and send replies."}</p>
    <div className="capabilities">{provider.capabilities.filter((c) => ["read_messages", "send_messages", "search", "attachments"].includes(c)).map((c) => <span key={c}>{c.replace(/_/g, " ")}</span>)}</div>
    <div className="provider-foot"><span>Minimum supported</span><strong>{provider.minimumAccountsPerAgent} accounts / agent</strong></div>
    {available ? <button className="connect-button" disabled={!ready || busy} onClick={onConnect}>{ready ? "Connect account" : "Configure OAuth first"}</button> : <p className="muted small">Connection flow not yet available</p>}
  </article>;
}
