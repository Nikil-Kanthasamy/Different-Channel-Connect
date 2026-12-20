import assert from "node:assert/strict";
import { once } from "node:events";
import express, { type RequestHandler } from "express";
import { createServer } from "node:http";
import { describe, it } from "node:test";
import { configuredPositiveInteger, createApiRateLimit, createAuthRateLimit, createRedisApiRateLimit, createRedisAuthRateLimit, createRedisTenantApiRateLimit, createTenantApiRateLimit, FixedWindowRateLimiter } from "../src/security/rate-limit.js";

describe("configuredPositiveInteger", () => {
  it("uses the fallback only when the setting is absent", () => {
    assert.equal(configuredPositiveInteger("LIMIT", 600, {} as NodeJS.ProcessEnv), 600);
    assert.equal(configuredPositiveInteger("LIMIT", 600, {
      LIMIT: "250",
    } as NodeJS.ProcessEnv), 250);
  });

  it("rejects malformed, non-decimal, zero, negative, fractional, and unsafe values", () => {
    for (const value of ["", "0", "-1", "1.5", "NaN", "Infinity", "1e3", "0x10", "9007199254740992"]) {
      assert.equal(configuredPositiveInteger("LIMIT", 600, {
        LIMIT: value,
      } as NodeJS.ProcessEnv), Number.NaN, value);
    }
  });

  it("rejects invalid defaults", () => {
    assert.throws(() => configuredPositiveInteger("LIMIT", 0, {} as NodeJS.ProcessEnv));
  });
});

describe("FixedWindowRateLimiter", () => {
  it("allows requests up to the limit and rejects the next request", () => {
    const limiter = new FixedWindowRateLimiter(60_000, 2);
    assert.equal(limiter.consume("client", 1_000).allowed, true);
    assert.equal(limiter.consume("client", 2_000).remaining, 0);
    const blocked = limiter.consume("client", 3_000);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.retryAfterSeconds, 58);
  });

  it("resets a bucket after the window expires", () => {
    const limiter = new FixedWindowRateLimiter(1_000, 1);
    assert.equal(limiter.consume("client", 1_000).allowed, true);
    assert.equal(limiter.consume("client", 1_500).allowed, false);
    assert.equal(limiter.consume("client", 2_000).allowed, true);
  });

  it("isolates different clients", () => {
    const limiter = new FixedWindowRateLimiter(1_000, 1);
    assert.equal(limiter.consume("one", 1_000).allowed, true);
    assert.equal(limiter.consume("two", 1_000).allowed, true);
  });

  it("preserves active quotas and removes future buckets when the clock moves backwards", () => {
    const limiter = new FixedWindowRateLimiter(60_000, 1, 2);
    assert.equal(limiter.consume("active", 1_000).allowed, true);
    assert.equal(limiter.consume("future", 2_000).allowed, true);

    // A clock rollback must not reset an already-active client's quota.
    assert.equal(limiter.consume("active", 1_500).allowed, false);
    // A bucket created in the future relative to the corrected clock is discarded.
    assert.equal(limiter.consume("future", 1_500).allowed, true);
  });

  it("does not evict active buckets when the bounded key store is full", () => {
    const limiter = new FixedWindowRateLimiter(60_000, 1, 2);
    assert.equal(limiter.consume("one", 1_000).allowed, true);
    assert.equal(limiter.consume("two", 1_000).allowed, true);

    const unknown = limiter.consume("three", 1_001);
    assert.equal(unknown.allowed, false);
    assert.equal(unknown.retryAfterSeconds, 60);

    // Existing clients retain their counters; a full store cannot reset quotas.
    assert.equal(limiter.consume("one", 1_002).allowed, false);
    assert.equal(limiter.consume("two", 1_002).allowed, false);

    // A new client can enter once expired buckets have been pruned.
    assert.equal(limiter.consume("three", 61_000).allowed, true);
  });
});


describe("general API rate limiting", () => {
  it("blocks requests after the configured per-client window allowance", async () => {
    const middleware = createApiRateLimit({ windowMs: 60_000, maxRequests: 1 });
    const invoke = async () => {
      let status = 200;
      let nextCalled = false;
      const headers = new Map<string, string>();
      const response = {
        setHeader: (name: string, value: string) => headers.set(name, value),
        status: (value: number) => { status = value; return response; },
        json: () => response,
      } as never;
      await middleware({ socket: { remoteAddress: "203.0.113.20" } } as never, response, (() => { nextCalled = true; }) as never);
      return { status, nextCalled, headers };
    };
    assert.equal((await invoke()).nextCalled, true);
    const blocked = await invoke();
    assert.equal(blocked.status, 429);
    assert.equal(blocked.nextCalled, false);
    assert.equal(blocked.headers.get("RateLimit-Limit"), "1");
  });

  it("does not let an untrusted forwarded-for header bypass the socket-address limit", async () => {
    const middleware = createApiRateLimit({ windowMs: 60_000, maxRequests: 1 });
    const invoke = async (forwardedFor: string) => {
      let status = 200;
      let nextCalled = false;
      const response = {
        setHeader() {},
        status(value: number) { status = value; return response; },
        json() { return response; },
      } as never;
      await middleware({
        socket: { remoteAddress: "203.0.113.22" },
        headers: { "x-forwarded-for": forwardedFor },
      } as never, response, (() => { nextCalled = true; }) as never);
      return { status, nextCalled };
    };
    assert.deepEqual(await invoke("198.51.100.10"), { status: 200, nextCalled: true });
    assert.deepEqual(await invoke("198.51.100.11"), { status: 429, nextCalled: false });
  });

  it("keeps Redis source-IP buckets independent of untrusted forwarded-for values", async () => {
    const counts = new Map<string, number>();
    const middleware = createRedisApiRateLimit({
      async eval(_script, _keys, key, windowMs) {
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        return [count, windowMs];
      },
    }, { maxRequests: 1 });
    const invoke = async (forwardedFor: string) => {
      let status = 200;
      let nextCalled = false;
      const response = {
        setHeader() {},
        status(value: number) { status = value; return response; },
        json() { return response; },
      } as never;
      await middleware({
        socket: { remoteAddress: "203.0.113.23" },
        headers: { "x-forwarded-for": forwardedFor },
      } as never, response, (() => { nextCalled = true; }) as never);
      return { status, nextCalled };
    };
    assert.deepEqual(await invoke("198.51.100.20"), { status: 200, nextCalled: true });
    assert.deepEqual(await invoke("198.51.100.21"), { status: 429, nextCalled: false });
  });

  it("uses Redis counters across API middleware instances and fails closed", async () => {
    const counts = new Map<string, number>();
    const redis = {
      async eval(_script: string, _keys: number, key: string, windowMs: number) {
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        return [count, windowMs];
      },
    };
    const first = createRedisApiRateLimit(redis, { maxRequests: 1 });
    const second = createRedisApiRateLimit(redis, { maxRequests: 1 });
    const invoke = async (middleware: typeof first) => {
      let status = 200;
      let nextCalled = false;
      const response = {
        setHeader() {},
        status(value: number) { status = value; return response; },
        json() { return response; },
      } as never;
      await middleware({ socket: { remoteAddress: "203.0.113.21" } } as never, response, (() => { nextCalled = true; }) as never);
      return { status, nextCalled };
    };
    assert.deepEqual(await invoke(first), { status: 200, nextCalled: true });
    assert.deepEqual(await invoke(second), { status: 429, nextCalled: false });
    const unavailable = createRedisApiRateLimit({ async eval() { throw new Error("offline"); } });
    assert.deepEqual(await invoke(unavailable), { status: 503, nextCalled: false });
  });
});

describe("tenant-scoped API rate limiting", () => {
  it("isolates tenants in the local fallback limiter", async () => {
    const middleware = createTenantApiRateLimit({ maxRequests: 1 });
    const invoke = async (tenantId: string) => {
      let status = 200;
      let nextCalled = false;
      const response = {
        setHeader() {},
        status(value: number) { status = value; return response; },
        json() { return response; },
      } as never;
      await middleware({ auth: { tenantId } } as never, response, (() => { nextCalled = true; }) as never);
      return { status, nextCalled };
    };
    assert.deepEqual(await invoke("tenant-a"), { status: 200, nextCalled: true });
    assert.deepEqual(await invoke("tenant-b"), { status: 200, nextCalled: true });
    assert.deepEqual(await invoke("tenant-a"), { status: 429, nextCalled: false });
  });

  it("shares per-tenant Redis counters across middleware instances and fails closed", async () => {
    const counts = new Map<string, number>();
    const redis = {
      async eval(_script: string, _keys: number, key: string, windowMs: number) {
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        return [count, windowMs];
      },
    };
    const first = createRedisTenantApiRateLimit(redis, { maxRequests: 1 });
    const second = createRedisTenantApiRateLimit(redis, { maxRequests: 1 });
    const invoke = async (middleware: typeof first, tenantId: string) => {
      let status = 200;
      let nextCalled = false;
      const response = {
        setHeader() {},
        status(value: number) { status = value; return response; },
        json() { return response; },
      } as never;
      await middleware({ auth: { tenantId } } as never, response, (() => { nextCalled = true; }) as never);
      return { status, nextCalled };
    };
    assert.deepEqual(await invoke(first, "tenant-a"), { status: 200, nextCalled: true });
    assert.deepEqual(await invoke(second, "tenant-a"), { status: 429, nextCalled: false });
    assert.deepEqual(await invoke(first, "tenant-b"), { status: 200, nextCalled: true });
    const unavailable = createRedisTenantApiRateLimit({ async eval() { throw new Error("offline"); } });
    assert.deepEqual(await invoke(unavailable, "tenant-a"), { status: 503, nextCalled: false });
  });

  it("rejects missing tenant identity before consuming a quota", async () => {
    const middleware = createTenantApiRateLimit();
    let status = 200;
    let nextCalled = false;
    const response = {
      setHeader() {},
      status(value: number) { status = value; return response; },
      json() { return response; },
    } as never;
    await middleware({ auth: undefined } as never, response, (() => { nextCalled = true; }) as never);
    assert.equal(status, 401);
    assert.equal(nextCalled, false);
  });
});

describe("Redis-backed authentication rate limiting", () => {
  it("shares counters across middleware instances using the same Redis backend", async () => {
    const counts = new Map<string, number>();
    const redis = {
      async eval(_script: string, _keys: number, key: string, windowMs: number) {
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        return [count, windowMs];
      },
    };
    const first = createRedisAuthRateLimit(redis, { maxRequests: 2, windowMs: 60_000 });
    const second = createRedisAuthRateLimit(redis, { maxRequests: 2, windowMs: 60_000 });
    const invoke = async (middleware: typeof first) => {
      let status = 200;
      let body: unknown;
      let nextCalled = false;
      const headers = new Map<string, string>();
      const request = { socket: { remoteAddress: "198.51.100.7" } } as never;
      const response = {
        setHeader: (name: string, value: string) => headers.set(name, value),
        status: (value: number) => { status = value; return response; },
        json: (value: unknown) => { body = value; return response; },
      } as never;
      await middleware(request, response, (() => { nextCalled = true; }) as never);
      return { status, body, nextCalled, headers };
    };
    assert.equal((await invoke(first)).nextCalled, true);
    assert.equal((await invoke(second)).nextCalled, true);
    const blocked = await invoke(first);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.nextCalled, false);
    assert.equal(blocked.headers.get("RateLimit-Remaining"), "0");
  });

  it("fails closed when the shared Redis service is unavailable", async () => {
    const middleware = createRedisAuthRateLimit({
      async eval() { throw new Error("Redis unavailable"); },
    });
    let status = 200;
    let nextCalled = false;
    const response = {
      setHeader() {},
      status(value: number) { status = value; return response; },
      json() { return response; },
    } as never;
    await middleware({ socket: { remoteAddress: "198.51.100.8" } } as never, response, (() => { nextCalled = true; }) as never);
    assert.equal(status, 503);
    assert.equal(nextCalled, false);
  });
});


describe("authentication request parsing order", () => {
  it("applies the auth IP quota before parsing login JSON", async () => {
    const app = express();
    const authRateLimit = createAuthRateLimit({ maxRequests: 1 });
    app.post("/api/v1/auth/login", authRateLimit);
    app.use(express.json({ limit: "1mb" }));
    let loginCalls = 0;
    app.post("/api/v1/auth/login", (_request, response) => {
      loginCalls += 1;
      response.status(200).json({ accepted: true });
    });
    app.use((error: unknown, _request: express.Request, response: express.Response, next: express.NextFunction) => {
      if (response.headersSent) { next(error); return; }
      const status = typeof error === "object" && error !== null && "status" in error && typeof error.status === "number"
        ? error.status : 500;
      response.status(status === 413 ? 413 : 500).json({ error: status === 413 ? "Request body is too large" : "Internal server error" });
    });
    const server = createServer(app);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const url = `http://127.0.0.1:${address.port}/api/v1/auth/login`;
      // Unrelated methods must not consume the POST login attempt quota.
      const readOnly = await fetch(url, { method: "GET" });
      assert.equal(readOnly.status, 404);
      const first = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "owner@example.test", password: "not-a-real-password" }),
      });
      assert.equal(first.status, 200);
      const second = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ payload: "x".repeat(1024 * 1024 + 1) }),
      });
      assert.equal(second.status, 429);
      assert.deepEqual(await second.json(), { error: "Too many authentication attempts. Please try again later." });
      assert.equal(loginCalls, 1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});


describe("general API request parsing order", () => {
  it("applies the source-IP quota before parsing JSON request bodies", async () => {
    const app = express();
    app.use("/api/v1", createApiRateLimit({ maxRequests: 1 }));
    app.use(express.json({ limit: "1mb" }));
    let routeCalls = 0;
    app.post("/api/v1/resource", (_request, response) => {
      routeCalls += 1;
      response.status(200).json({ accepted: true });
    });
    app.use((error: unknown, _request: express.Request, response: express.Response, next: express.NextFunction) => {
      if (response.headersSent) { next(error); return; }
      const status = typeof error === "object" && error !== null && "status" in error && typeof error.status === "number"
        ? error.status : 500;
      response.status(status === 413 ? 413 : 500).json({ error: status === 413 ? "Request body is too large" : "Internal server error" });
    });
    const server = createServer(app);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const url = `http://127.0.0.1:${address.port}/api/v1/resource`;
      const first = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value: "small" }),
      });
      assert.equal(first.status, 200);
      const second = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ payload: "x".repeat(1024 * 1024 + 1) }),
      });
      assert.equal(second.status, 429);
      assert.deepEqual(await second.json(), { error: "API request rate limit exceeded. Please retry later." });
      assert.equal(routeCalls, 1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

describe("trusted reverse-proxy rate-limit identity", () => {
  it("uses forwarded client IPs only when the socket peer is explicitly trusted", async () => {
    const app = express();
    app.set("trust proxy", ["127.0.0.1"]);
    app.use("/api/v1", createApiRateLimit({ maxRequests: 1 }));
    app.get("/api/v1/resource", (_request, response) => response.status(204).end());
    const server = createServer(app);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const url = `http://127.0.0.1:${address.port}/api/v1/resource`;
      const send = (forwardedFor: string) => fetch(url, {
        headers: { "x-forwarded-for": forwardedFor },
      });
      assert.equal((await send("198.51.100.10")).status, 204);
      assert.equal((await send("198.51.100.11")).status, 204);
      assert.equal((await send("198.51.100.10")).status, 429);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("keeps untrusted forwarded-for values on the socket peer quota", async () => {
    const app = express();
    app.use("/api/v1", createApiRateLimit({ maxRequests: 1 }));
    app.get("/api/v1/resource", (_request, response) => response.status(204).end());
    const server = createServer(app);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const url = `http://127.0.0.1:${address.port}/api/v1/resource`;
      const send = (forwardedFor: string) => fetch(url, {
        headers: { "x-forwarded-for": forwardedFor },
      });
      assert.equal((await send("198.51.100.10")).status, 204);
      assert.equal((await send("198.51.100.11")).status, 429);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

describe("trusted client IP propagation to all source-IP limiters", () => {
  it("uses request.ip for local and Redis-backed API and authentication buckets", async () => {
    const invoke = async (middleware: RequestHandler, ip: string) => {
      let status = 200;
      let nextCalled = false;
      const response = {
        setHeader() {},
        status(value: number) { status = value; return response; },
        json() { return response; },
      } as never;
      await middleware({
        ip,
        socket: { remoteAddress: "127.0.0.1" },
      } as never, response, (() => { nextCalled = true; }) as never);
      return { status, nextCalled };
    };
    const localAuth = createAuthRateLimit({ maxRequests: 1 });
    assert.deepEqual(await invoke(localAuth, "198.51.100.30"), { status: 200, nextCalled: true });
    assert.deepEqual(await invoke(localAuth, "198.51.100.31"), { status: 200, nextCalled: true });
    assert.deepEqual(await invoke(localAuth, "198.51.100.30"), { status: 429, nextCalled: false });

    const makeRedis = () => {
      const counts = new Map<string, number>();
      return {
        async eval(_script: string, _keys: number, key: string, windowMs: number) {
          const count = (counts.get(key) ?? 0) + 1;
          counts.set(key, count);
          return [count, windowMs];
        },
      };
    };
    const redisApi = createRedisApiRateLimit(makeRedis(), { maxRequests: 1 });
    assert.deepEqual(await invoke(redisApi, "198.51.100.32"), { status: 200, nextCalled: true });
    assert.deepEqual(await invoke(redisApi, "198.51.100.33"), { status: 200, nextCalled: true });
    assert.deepEqual(await invoke(redisApi, "198.51.100.32"), { status: 429, nextCalled: false });

    const redisAuth = createRedisAuthRateLimit(makeRedis(), { maxRequests: 1 });
    assert.deepEqual(await invoke(redisAuth, "198.51.100.34"), { status: 200, nextCalled: true });
    assert.deepEqual(await invoke(redisAuth, "198.51.100.35"), { status: 200, nextCalled: true });
    assert.deepEqual(await invoke(redisAuth, "198.51.100.34"), { status: 429, nextCalled: false });
  });
});
