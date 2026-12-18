import { Router, type RequestHandler } from "express";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";

const inputSchema = z.object({
  mode: z.enum(["OFF", "BLACKLIST", "WHITELIST"]),
  senderIdentifiers: z.array(z.string().trim().min(1).max(512)).max(1000).default([]),
});
function toDatabaseMode(mode: "OFF" | "BLACKLIST" | "WHITELIST") {
  return mode === "BLACKLIST" ? "BLOCKLIST" : mode === "WHITELIST" ? "ALLOWLIST" : "OFF";
}
function fromDatabaseMode(mode: "OFF" | "BLOCKLIST" | "ALLOWLIST"): "OFF" | "BLACKLIST" | "WHITELIST" {
  return mode === "BLOCKLIST" ? "BLACKLIST" : mode === "ALLOWLIST" ? "WHITELIST" : "OFF";
}
function normalize(provider: string, value: string): string {
  const trimmed = value.trim();
  if (provider === "WHATSAPP") return trimmed.replace(/\D/g, "");
  return trimmed.replace(/^@/, "").toLowerCase();
}
function parseCsvFirstColumn(csv: string): string[] {
  return csv.split(/\r?\n/).map((line) => {
    const first = line.split(",")[0] ?? "";
    return first.trim().replace(/^"|"$/g, "").replace(/""/g, '"');
  }).filter(Boolean);
}

export function createSenderRuleRouter(prisma: PrismaClient, requireAuth: RequestHandler): Router {
  const router = Router();
  const base = "/agents/:agentId/accounts/:accountId/sender-rules";

  async function findAccount(request: Parameters<RequestHandler>[0], response: Parameters<RequestHandler>[1]) {
    if (!request.auth) {
      response.status(401).json({ error: "Authentication required" });
      return undefined;
    }
    const account = await prisma.channelAccount.findFirst({
      where: {
        id: String(request.params.accountId),
        agentId: String(request.params.agentId),
        tenantId: request.auth.tenantId,
      },
      select: { id: true, provider: true },
    });
    if (!account) {
      response.status(404).json({ error: "Channel account not found" });
      return undefined;
    }
    return account;
  }

  router.get(base, requireAuth, async (request, response) => {
    const account = await findAccount(request, response);
    if (!account) return;
    const rule = await prisma.senderRule.findUnique({ where: { channelAccountId: account.id } });
    response.json({
      mode: fromDatabaseMode(rule?.mode ?? "OFF"),
      senderIdentifiers: rule?.senderIdentifiers ?? [],
    });
  });

  router.put(base, requireAuth, async (request, response) => {
    const account = await findAccount(request, response);
    if (!account) return;
    const parsed = inputSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Invalid sender rules", details: parsed.error.flatten() });
      return;
    }
    const identifiers = [...new Set(parsed.data.senderIdentifiers.map((value) => normalize(account.provider, value)))];
    const rule = await prisma.senderRule.upsert({
      where: { channelAccountId: account.id },
      create: {
        channelAccountId: account.id,
        mode: toDatabaseMode(parsed.data.mode),
        senderIdentifiers: identifiers,
      },
      update: {
        mode: toDatabaseMode(parsed.data.mode),
        senderIdentifiers: identifiers,
      },
    });
    response.json({ mode: fromDatabaseMode(rule.mode), senderIdentifiers: rule.senderIdentifiers });
  });

  router.post(base + "/import", requireAuth, async (request, response) => {
    const account = await findAccount(request, response);
    if (!account) return;
    const parsed = z.object({
      csv: z.string().min(1).max(100_000),
      mode: z.enum(["BLACKLIST", "WHITELIST"]).optional(),
    }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Provide CSV text with one sender identifier per row" });
      return;
    }
    const imported = parseCsvFirstColumn(parsed.data.csv).slice(0, 100);
    const existing = await prisma.senderRule.findUnique({ where: { channelAccountId: account.id } });
    const identifiers = [...new Set([
      ...(existing?.senderIdentifiers ?? []),
      ...imported.map((value) => normalize(account.provider, value)),
    ])];
    const rule = await prisma.senderRule.upsert({
      where: { channelAccountId: account.id },
      create: {
        channelAccountId: account.id,
        mode: toDatabaseMode(parsed.data.mode ?? (existing ? fromDatabaseMode(existing.mode) : "BLACKLIST")),
        senderIdentifiers: identifiers,
      },
      update: {
        mode: toDatabaseMode(parsed.data.mode ?? (existing ? fromDatabaseMode(existing.mode) : "BLACKLIST")),
        senderIdentifiers: identifiers,
      },
    });
    response.json({
      mode: fromDatabaseMode(rule.mode),
      importedCount: imported.length,
      senderIdentifiers: rule.senderIdentifiers,
    });
  });

  return router;
}
