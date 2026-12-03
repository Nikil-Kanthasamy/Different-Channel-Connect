import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const schemaPath = resolve(process.cwd(), "../../prisma/schema.prisma");
const migrationsPath = resolve(process.cwd(), "../../prisma/migrations");
const initialPath = resolve(migrationsPath, "0001_initial");

if (!existsSync(schemaPath)) {
  throw new Error("Run this command from apps/api so the shared Prisma schema can be found.");
}
if (existsSync(initialPath)) {
  throw new Error("prisma/migrations/0001_initial already exists; use Prisma migrate dev to create a subsequent migration.");
}
if (existsSync(migrationsPath) && existsSync(resolve(migrationsPath, "migration_lock.toml"))) {
  throw new Error("A migration history already exists; do not generate another initial migration.");
}

const prisma = process.platform === "win32" ? "npx.cmd" : "npx";
const sql = execFileSync(prisma, [
  "prisma",
  "migrate",
  "diff",
  "--from-empty",
  "--to-schema-datamodel",
  schemaPath,
  "--script",
], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

if (!sql.trim()) {
  throw new Error("Prisma generated an empty initial migration; refusing to write it.");
}

mkdirSync(initialPath, { recursive: true });
writeFileSync(resolve(initialPath, "migration.sql"), sql);
mkdirSync(migrationsPath, { recursive: true });
writeFileSync(resolve(migrationsPath, "migration_lock.toml"), 'provider = "postgresql"\n');
process.stdout.write("Created prisma/migrations/0001_initial/migration.sql. Review and commit it before deployment.\n");
