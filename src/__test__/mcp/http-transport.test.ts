import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Server } from "node:http";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { createHttpApp } from "../../mcp/transports/http.js";
import type { TailscaleService } from "../../tailscale/service.js";
import { makeConfig, silentLogger } from "./helpers.js";

let server: Server;
let port: number;

beforeAll(async () => {
  const app = createHttpApp({
    config: makeConfig({
      MCP_HTTP_BEARER_TOKEN: "secret",
      MCP_ALLOWED_HOSTS: "custom.local,fd7a::1",
      MCP_ALLOWED_ORIGINS: "https://mcp.example.ts.net,http://[::1]:3000",
    }),
    logger: silentLogger,
    tailscale: {} as TailscaleService,
  });
  server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  port = (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.close();
});

function send(
  method: string,
  path: string,
  host: string,
  options: { origin?: string; token?: string; body?: string } = {},
): Promise<number> {
  return sendWithHeaders(method, path, host, options).then((r) => r.status);
}

function sendWithHeaders(
  method: string,
  path: string,
  host: string,
  {
    token,
    body,
    origin,
  }: { origin?: string; token?: string; body?: string } = {},
): Promise<{ status: number; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          host,
          ...(origin === undefined ? {} : { origin }),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
      },
      (res) => {
        res.resume();
        resolve({ status: res.statusCode ?? 0, headers: res.headers });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

const getMcp = (host: string, token?: string) =>
  send("GET", "/mcp", host, { token });

describe("HTTP transport Host check", () => {
  test("accepts tailnet and allowlisted hosts", async () => {
    expect(await getMcp("mcp.tailnet-name.ts.net", "secret")).toBe(405);
    expect(await getMcp("custom.local:3000", "secret")).toBe(405);
    expect(await getMcp(`localhost:${port}`, "secret")).toBe(405);
    expect(await getMcp(`[::1]:${port}`, "secret")).toBe(405);
    expect(await getMcp("[fd7a::1]:3000", "secret")).toBe(405);
  });

  test("rejects other hosts before checking the token", async () => {
    expect(await getMcp("evil.example.com", "secret")).toBe(403);
    expect(await getMcp("evil.example.com")).toBe(403);
  });

  test("requires the bearer token on an allowed host", async () => {
    expect(await getMcp("mcp.tailnet-name.ts.net")).toBe(401);
  });

  test("rejects a disallowed host before reading the body", async () => {
    expect(
      await send("POST", "/mcp", "evil.example.com", { body: "{bad" }),
    ).toBe(403);
    expect(
      await send("POST", "/other", "evil.example.com", { body: "{bad" }),
    ).toBe(404);
  });

  test("parses JSON on an authenticated POST /mcp up to 1mb", async () => {
    const host = "mcp.tailnet-name.ts.net";
    expect(
      await send("POST", "/mcp", host, { token: "secret", body: "{bad" }),
    ).toBe(400);
    const underLimit = JSON.stringify({ pad: "x".repeat(200 * 1024) });
    expect(
      await send("POST", "/mcp", host, { token: "secret", body: underLimit }),
    ).not.toBe(413);
    const oversized = JSON.stringify({ pad: "x".repeat(1024 * 1024) });
    expect(
      await send("POST", "/mcp", host, { token: "secret", body: oversized }),
    ).toBe(413);
  });
});

test("checks exact browser origins before parsing", async () => {
  for (const origin of [
    "null",
    "https://other.ts.net",
    "https://mcp.example.ts.net/",
    "http://mcp.example.ts.net",
    "https://mcp.example.ts.net:444",
  ]) {
    expect(
      await send("POST", "/mcp", "localhost", {
        origin,
        token: "secret",
        body: "{",
      }),
    ).toBe(403);
  }
  for (const origin of ["https://mcp.example.ts.net", "http://[::1]:3000"]) {
    expect(
      await send("GET", "/mcp", "localhost", { origin, token: "secret" }),
    ).toBe(405);
  }
});

test("answers CORS preflights for allowed origins without a token", async () => {
  const origin = "https://mcp.example.ts.net";
  const preflight = await sendWithHeaders("OPTIONS", "/mcp", "localhost", {
    origin,
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers["access-control-allow-origin"]).toBe(origin);
  const allowed = String(preflight.headers["access-control-allow-headers"])
    .split(",")
    .map((h) => h.trim().toLowerCase());
  for (const header of [
    "authorization",
    "content-type",
    "accept",
    "mcp-protocol-version",
    "mcp-method",
    "mcp-name",
  ])
    expect(allowed).toContain(header);
  expect(
    await send("OPTIONS", "/mcp", "localhost", {
      origin: "https://other.ts.net",
    }),
  ).toBe(403);
  const unauthenticated = await sendWithHeaders("POST", "/mcp", "localhost", {
    origin,
    body: "{}",
  });
  expect(unauthenticated.status).toBe(401);
  const authed = await sendWithHeaders("GET", "/mcp", "localhost", {
    origin,
    token: "secret",
  });
  expect(authed.status).toBe(405);
  expect(authed.headers["access-control-allow-origin"]).toBe(origin);
});
