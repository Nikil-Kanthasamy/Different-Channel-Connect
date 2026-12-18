import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { NextFunction, Request, Response } from "express";
import type { PrismaClient } from "@prisma/client";

const scrypt = promisify(scryptCallback);
const SESSION_DAYS = 30;
const DUMMY_PASSWORD_HASH = "scrypt$" + Buffer.alloc(16, 0x5a).toString("base64url") + "$" + Buffer.alloc(64).toString("base64url");

declare global {
  namespace Express {
    interface Request {
      auth?: { userId: string; tenantId: string; sessionId: string; email: string };
    }
  }
}

export async function hashPassword(password: string): Promise<string> {
  if (password.length < 12 || password.length > 256) {
    throw new Error("Password must be between 12 and 256 characters");
  }
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, 64) as Buffer;
  return "scrypt$" + salt.toString("base64url") + "$" + derived.toString("base64url");
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const [scheme, saltText, hashText, extra] = encoded.split("$");
  if (
    scheme !== "scrypt" ||
    extra !== undefined ||
    !saltText ||
    !hashText ||
    !/^[A-Za-z0-9_-]+$/.test(saltText) ||
    !/^[A-Za-z0-9_-]+$/.test(hashText)
  ) return false;
  const salt = Buffer.from(saltText, "base64url");
  const expected = Buffer.from(hashText, "base64url");
  // Keep corrupted or unexpected database values from selecting unbounded scrypt work.
  if (salt.length !== 16 || expected.length !== 64) return false;
  const actual = await scrypt(password, salt, 64) as Buffer;
  return timingSafeEqual(expected, actual);
}

export async function verifyPasswordOrDummy(password: string, encoded?: string): Promise<boolean> {
  const valid = await verifyPassword(password, encoded ?? DUMMY_PASSWORD_HASH);
  return encoded !== undefined && valid;
}

export function createSessionToken(): { token: string; tokenHash: string; expiresAt: Date } {
  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  return { token, tokenHash, expiresAt };
}

export function sessionAuth(prisma: PrismaClient) {
  return async (request: Request, response: Response, next: NextFunction) => {
    const authorization = request.header("authorization") ?? "";
    // Session tokens are 32 random bytes encoded as 43 base64url characters.
    // Treat the HTTP auth scheme case-insensitively, but reject malformed tokens before querying storage.
    const match = /^Bearer +([A-Za-z0-9_-]{43})$/i.exec(authorization);
    const token = match?.[1] ?? "";
    if (!token) {
      response.status(401).json({ error: "Authentication required" });
      return;
    }
    const tokenHash = createHash("sha256").update(token).digest("hex");
    try {
      const session = await prisma.session.findUnique({
        where: { tokenHash },
        include: { user: { select: { id: true, tenantId: true, email: true } } },
      });
      if (!session) {
        response.status(401).json({ error: "Session expired or invalid" });
        return;
      }
      if (session.expiresAt <= new Date()) {
        // Idempotent cleanup avoids a concurrent request turning an expired session into a 503.
        await prisma.session.deleteMany({ where: { id: session.id, expiresAt: { lte: new Date() } } });
        response.status(401).json({ error: "Session expired or invalid" });
        return;
      }
      request.auth = {
        userId: session.user.id,
        tenantId: session.user.tenantId,
        sessionId: session.id,
        email: session.user.email,
      };
      next();
    } catch {
      response.status(503).json({ error: "Authentication service unavailable" });
    }
  };
}
