import { useEffect, useState } from "react";

type Provider = {
  id: string;
  label: string;
  family: "messaging" | "email";
  auth: string;
  minimumAccountsPerAgent: number;
  capabilities: string[];
};

type CatalogResponse = {
  providers: Provider[];
  defaultMaxAccountsPerAgentPerProvider: number;
};

type ReadinessResponse = {
  providers: Record<string, boolean>;
  note: string;
};

const API = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:4101";

export default function App() {
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [readiness, setReadiness] = useState<ReadinessResponse | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    Promise.all([
      fetch(API + "/api/v1/providers").then((r) => {
        if (!r.ok) throw new Error("Could not load provider catalog");
        return r.json() as Promise<CatalogResponse>;
      }),
      fetch(API + "/api/v1/providers/readiness").then((r) => {
        if (!r.ok) throw new Error("Could not load provider readiness");
        return r.json() as Promise<ReadinessResponse>;
      }),
    ])
      .then(([providerData, readinessData]) => {
        if (!active) return;
        setCatalog(providerData);
        setReadiness(readinessData);
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : "API unavailable");
      });
    return () => {
      active = false;
    };
  }, []);

  const messaging = catalog?.providers.filter((p) => p.family === "messaging") ?? [];
  const email = catalog?.providers.filter((p) => p.family === "email") ?? [];

  return (
    <main className="shell">
      <header className="topbar">
        <div className="brand-mark">DC</div>
        <div>
          <p className="eyebrow">COMMUNICATIONS WORKSPACE</p>
          <h1>Different Channel Connect</h1>
        </div>
        <span className="capacity">4+ accounts / provider</span>
      </header>

      <section className="intro">
        <p className="eyebrow">AGENT CHANNELS</p>
        <h2>All your conversations, in one place.</h2>
        <p>Connect messaging and email providers to an agent, then view, read, and send from the correct account.</p>
      </section>

      {error && <div className="notice error">{error}. Start the API service and refresh this page.</div>}
      {!catalog && !error && <div className="notice">Loading provider configuration…</div>}

      <section className="section">
        <div className="section-heading">
          <div><p className="eyebrow">MESSAGING</p><h3>Social and chat channels</h3></div>
          <span>{messaging.length} providers</span>
        </div>
        <div className="provider-grid">
          {messaging.map((provider) => <ProviderCard key={provider.id} provider={provider} ready={readiness?.providers[provider.id] ?? false} />)}
        </div>
      </section>

      <section className="section">
        <div className="section-heading">
          <div><p className="eyebrow">EMAIL</p><h3>Email accounts</h3></div>
          <span>{email.length} providers</span>
        </div>
        <div className="provider-grid">
          {email.map((provider) => <ProviderCard key={provider.id} provider={provider} ready={readiness?.providers[provider.id] ?? false} />)}
        </div>
      </section>

      <footer>
        <p>Provider readiness only checks whether configuration values exist. It does not confirm live authentication.</p>
        <p>Account capacity is configurable. Production account connections require OAuth/provider adapters and server-side authorization.</p>
      </footer>
    </main>
  );
}

function ProviderCard({ provider, ready }: { provider: Provider; ready: boolean }) {
  const symbols: Record<string, string> = {
    whatsapp: "WA", instagram: "IG", linkedin: "in", telegram: "TG",
    gmail: "G", outlook: "O", imap_smtp: "@",
  };
  return (
    <article className="provider-card">
      <div className="provider-head">
        <div className="provider-icon">{symbols[provider.id] ?? "CH"}</div>
        <div className="provider-status">
          <span className={ready ? "dot ready" : "dot"} />
          {ready ? "Configured" : "Setup needed"}
        </div>
      </div>
      <h4>{provider.label}</h4>
      <p className="provider-description">{provider.family === "email" ? "Read inboxes, manage threads, and send email." : "View conversations, read messages, and send replies."}</p>
      <div className="capabilities">
        {provider.capabilities.filter((c) => ["read_messages", "send_messages", "search", "attachments"].includes(c)).map((capability) => (
          <span key={capability}>{capability.replaceAll("_", " ")}</span>
        ))}
      </div>
      <div className="provider-foot">
        <span>Minimum supported</span>
        <strong>{provider.minimumAccountsPerAgent} accounts / agent</strong>
      </div>
    </article>
  );
}