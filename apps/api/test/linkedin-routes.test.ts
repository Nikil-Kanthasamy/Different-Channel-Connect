import assert from "node:assert/strict";
import express from "express";
import type { PrismaClient } from "@prisma/client";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import { createLinkedInRouter } from "../src/channels/linkedin-routes.js";

const originalAppBaseUrl = process.env.APP_BASE_URL;

async function requestCallback(query: string) {
  const app = express();
  const prisma = {} as PrismaClient;
  app.use(createLinkedInRouter(prisma, (_request, _response, next) => next()));
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port");
  try {
    return await fetch(`http://127.0.0.1:${address.port}/oauth/linkedin/callback${query}`, {
      redirect: "manual",
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

afterEach(() => {
  if (originalAppBaseUrl === undefined) delete process.env.APP_BASE_URL;
  else process.env.APP_BASE_URL = originalAppBaseUrl;
});

describe("LinkedIn OAuth callback browser redirects", () => {
  it("redirects callbacks missing authorization code or state back to the app", async () => {
    process.env.APP_BASE_URL = "https://workspace.example.test";
    const response = await requestCallback("?state=signed-state");
    assert.equal(response.status, 303);
    const destination = new URL(response.headers.get("location")!);
    assert.equal(destination.origin, "https://workspace.example.test");
    assert.match(destination.searchParams.get("error") ?? "", /incomplete/i);
  });

  it("redirects provider-denied authorization responses back to the app", async () => {
    process.env.APP_BASE_URL = "https://workspace.example.test";
    const response = await requestCallback("?error=access_denied&error_description=User%20cancelled");
    assert.equal(response.status, 303);
    const destination = new URL(response.headers.get("location")!);
    assert.equal(destination.origin, "https://workspace.example.test");
    assert.match(destination.searchParams.get("error") ?? "", /cancelled or denied/i);
  });

  it("redirects callbacks with an empty query back to the app", async () => {
    process.env.APP_BASE_URL = "https://workspace.example.test";
    const response = await requestCallback("");
    assert.equal(response.status, 303);
    const destination = new URL(response.headers.get("location")!);
    assert.match(destination.searchParams.get("error") ?? "", /incomplete/i);
  });

  it("rejects tampered OAuth state without exposing a raw API error", async () => {
    process.env.APP_BASE_URL = "https://workspace.example.test";
    const response = await requestCallback("?state=forged-state&code=authorization-code");
    assert.equal(response.status, 303);
    const destination = new URL(response.headers.get("location")!);
    assert.equal(destination.origin, "https://workspace.example.test");
    assert.match(destination.searchParams.get("error") ?? "", /connection failed/i);
  });
});
