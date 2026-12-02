import "dotenv/config";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { z } from "zod";
import {
  DEFAULT_MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT,
  PROVIDERS,
  getProvider,
} from "./channels/catalog.js";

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
      Number(process.env.MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT) ||
      DEFAULT_MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT,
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

  const provider = getProvider(parsed.data.providerId);
  if (!provider) {
    response.status(404).json({ error: "Unknown provider" });
    return;
  }

  const configuredMax =
    parsed.data.maxAccounts ??
    (Number(process.env.MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT) ||
      DEFAULT_MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT);

  const allowed = parsed.data.currentCount + parsed.data.requestedCount <= configuredMax;
  response.json({
    providerId: provider.id,
    minimumSupportedAccounts: provider.minimumAccountsPerAgent,
    configuredMaximum: configuredMax,
    allowed,
    remainingAfterRequest: Math.max(
      0,
      configuredMax - parsed.data.currentCount - parsed.data.requestedCount,
    ),
  });
});

app.listen(port, () => {
  console.log("Different Channel Connect API listening on port " + port);
});