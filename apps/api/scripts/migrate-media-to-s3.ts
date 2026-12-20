import "dotenv/config";
import { PrismaClient, Provider } from "@prisma/client";
import {
  copyMediaObject,
  createProviderMediaStorage,
  type MediaStorageProvider,
} from "../src/channels/media-storage.js";

const providerMap: Record<MediaStorageProvider, Provider> = {
  instagram: Provider.INSTAGRAM,
  whatsapp: Provider.WHATSAPP,
  telegram: Provider.TELEGRAM,
};

function parseProviders(): MediaStorageProvider[] {
  const raw = process.argv.find((value) => value.startsWith("--providers="))?.slice("--providers=".length);
  if (!raw) return ["instagram", "whatsapp", "telegram"];
  const values = raw.split(",").map((value) => value.trim().toLowerCase());
  if (values.length === 0 || values.some((value) => !["instagram", "whatsapp", "telegram"].includes(value))) {
    throw new Error("--providers must be a comma-separated subset of instagram,whatsapp,telegram");
  }
  return [...new Set(values)] as MediaStorageProvider[];
}

function contentType(value: string | null): string {
  return value && /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/.test(value)
    ? value
    : "application/octet-stream";
}

const execute = process.argv.includes("--execute");
const prisma = new PrismaClient();

try {
  const providers = parseProviders();
  console.log(execute
    ? "Media migration mode: EXECUTE (local objects will be copied to S3; local files are retained)"
    : "Media migration mode: DRY RUN (no destination objects will be written)");
  for (const provider of providers) {
    const source = createProviderMediaStorage(provider, { mode: "local" });
    const destination = createProviderMediaStorage(provider, { mode: "s3" });
    let cursor: string | undefined;
    let scanned = 0;
    let copied = 0;
    let alreadyPresent = 0;
    let wouldCopy = 0;
    while (true) {
      const rows = await prisma.messageAttachment.findMany({
        where: {
          storageKey: { not: null },
          message: { conversation: { account: { provider: providerMap[provider] } } },
        },
        select: { id: true, storageKey: true, mimeType: true },
        orderBy: { id: "asc" },
        take: 100,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (rows.length === 0) break;
      for (const row of rows) {
        if (!row.storageKey) continue;
        const result = await copyMediaObject(
          source,
          destination,
          row.storageKey,
          contentType(row.mimeType),
          execute,
        );
        scanned += 1;
        if (result === "copied") copied += 1;
        else if (result === "already_present") alreadyPresent += 1;
        else wouldCopy += 1;
      }
      cursor = rows[rows.length - 1]!.id;
    }
    console.log(`${provider}: scanned=${scanned} copied=${copied} already-present=${alreadyPresent} would-copy=${wouldCopy}`);
  }
} catch (error) {
  console.error("Media migration failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
