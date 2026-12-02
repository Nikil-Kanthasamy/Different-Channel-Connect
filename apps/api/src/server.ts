import "dotenv/config";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { z } from "zod";
import { PROVIDERS } from "./channels/catalog.js";
import { evaluateAccountCapacity } from "./channels/capacity.js";
import { emailOAuthReadiness } from "./email/oauth-config.js";

const app = express();
const port = Number(process.env.PORT ?? 4101);

app.use(helmet());
app.use(cors({ origin: process.env.WEB_ORIGIN?.split(",") ?? false }));
app.use(express.json({ limit: "1mb" }));

app.get("/health", (_request, response) => {
  response.json({ status: "ok", service: "different-channel-connect-api" });
});

app.get("/api/v1/providers", (_request, response) => {
  response.json({
    providers: PROVIDERS,
    defaultMaxAccountsPerProviderPerAgent:
      Number(process.env.MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT) || 4,
  });
});

app.get("/api/v1/providers/readiness", (_request, response) => {
  const email = emailOAuthReadiness();
  response.json({
    providers: {
      whatsapp: Boolean(process.env.UNIPILE_DSN && process.env.UNIPILE_ACCESS_TOKEN),
      instagram: Boolean(process.env.UNIPILE_DSN && process.env.UNIPILE_ACCESS_TOKEN),
      linkedin: Boolean(process.env.UNIPILE_DSN && process.env.UNIPILE_ACCESS_TOKEN),
      telegram: Boolean(process.env.UNIPILE_DSN && process.env.UNIPILE_ACCESS_TOKEN),
      gmail: email.gmail,
      outlook: email.outlook,
      imap_smtp: false,
    },
    note: "Readiness indicates configuration presence only; it does not verify credentials or provider connectivity.",
  });
});

const accountLimitSchema = z.object({
  providerId: z.string(),
  currentCount: z.number().int().nonnegative(),
  requestedCount: z.number().int().positive().default(1),
  maxAccounts: z.number().int().positive().optional(),
});

app.post("/api/v1/providers/account-capacity/check", (request, response) => {
  const parsed = accountLimitSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "Invalid request", details: parsed.error.flatten() });
    return;
  }

  const configuredMaximum =
    parsed.data.maxAccounts ??
    (Number(process.env.MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT) || 4);
  const decision = evaluateAccountCapacity({
    providerId: parsed.data.providerId,
    currentCount: parsed.data.currentCount,
    requestedCount: parsed.data.requestedCount,
    configuredMaximum,
  });

  if (!decision) {
    response.status(404).json({ error: "Unknown provider" });
    return;
  }
  response.json(decision);
});

app.listen(port, () => {
  console.log("Different Channel Connect API listening on port " + port);
});
