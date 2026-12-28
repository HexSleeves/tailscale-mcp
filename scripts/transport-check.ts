import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";

const windows = process.platform === "win32";
const cwd = mkdtempSync(join(tmpdir(), "tailscale-mcp-"));
const origin = "https://client.test";
const requests: string[] = [];
const upstream = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    requests.push(`${req.method} ${new URL(req.url).pathname}`);
    await Bun.sleep(40);
    return Response.json({ devices: [{ id: "fixture", name: "test" }] });
  },
});
const token = "fixture".repeat(6);
const legacy = "2025-11-25";

type Mode = "stdio" | "http";

async function fixtureUrl() {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const url = new URL("/mcp", probe.url);
  await probe.stop(true);
  return url;
}

function startServer(mode: Mode, url: URL) {
  return Bun.spawn(
    [
      resolve(
        process.argv[2] ??
          process.env.MCP_TEST_BINARY ??
          (windows
            ? "target/debug/tailscale-mcp-server.exe"
            : "target/debug/tailscale-mcp-server"),
      ),
    ],
    {
      cwd,
      env: {
        ...(windows ? { SystemRoot: process.env.SystemRoot } : {}),
        MCP_TRANSPORT: mode,
        MCP_HTTP_BEARER_TOKEN: token,
        MCP_HTTP_PORT: url.port,
        MCP_ALLOWED_ORIGINS: origin,
        TAILSCALE_API_BASE_URL: upstream.url.origin,
        TAILSCALE_API_KEY: "fixture",
        TAILSCALE_CLI_PATH: join(cwd, "nonexistent"),
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    },
  );
}

function protocolMeta(version: string) {
  return {
    "io.modelcontextprotocol/protocolVersion": version,
    "io.modelcontextprotocol/clientCapabilities": {},
  };
}

function createRpc(
  child: ReturnType<typeof startServer>,
  mode: Mode,
  url: URL,
  version: string,
) {
  const modern = version !== legacy;
  const meta = protocolMeta(version);
  const lines = createInterface({
    input: Readable.from(child.stdout, { objectMode: false }),
  })[Symbol.asyncIterator]();
  let id = 0;
  return async function rpc(
    method: string,
    params: object = {},
    notification = false,
  ) {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      method,
      params: modern ? { ...params, _meta: meta } : params,
      id: notification ? undefined : ++id,
    });
    if (mode === "stdio") {
      child.stdin.write(`${body}\n`);
      await child.stdin.flush();
      if (notification) return;
      const line = await lines.next();
      assert(!line.done, `Server closed stdout before replying to ${method}`);
      return JSON.parse(line.value);
    }
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        Origin: origin,
        "MCP-Protocol-Version": version,
        ...(modern
          ? {
              "Mcp-Method": method,
              ...("name" in params ? { "Mcp-Name": String(params.name) } : {}),
            }
          : {}),
      },
      body,
    });
    const text = await res.text();
    assert(res.ok, text);
    assert.equal(res.headers.get("access-control-allow-origin"), origin);
    if (notification) return;
    return JSON.parse(
      text
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5) ?? text,
    );
  };
}

type Rpc = ReturnType<typeof createRpc>;

async function waitForHealth(url: URL) {
  for (let i = 0; i < 100; i++) {
    if (
      await fetch(new URL("/health", url)).then(
        (r) => r.ok,
        () => false,
      )
    )
      return;
    await Bun.sleep(25);
  }
  assert.fail("HTTP listener did not become healthy within 100 attempts");
}

async function checkAccess(url: URL) {
  const denied = await fetch(url, {
    method: "POST",
    headers: { Origin: origin },
  });
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get("access-control-allow-origin"), origin);
  for (const requested of [origin, "https://other.test"]) {
    const preflight = await fetch(url, {
      method: "OPTIONS",
      headers: {
        Origin: requested,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers":
          "authorization,content-type,mcp-method",
      },
    });
    assert.equal(preflight.status, requested === origin ? 204 : 403);
    assert.equal(
      preflight.headers.get("access-control-allow-origin"),
      requested === origin ? origin : null,
    );
    if (requested === origin) {
      assert.equal(
        preflight.headers.get("access-control-allow-methods"),
        "POST",
      );
      assert.match(
        preflight.headers.get("access-control-allow-headers") ?? "",
        /authorization/i,
      );
      assert.match(preflight.headers.get("vary") ?? "", /origin/i);
    }
  }
  for (const [origin, status] of [
    ["null", 403],
    ["https://other.test", 403],
    ["https://client.test", 405],
  ] as const) {
    const response = await fetch(url, {
      headers: { Origin: origin, Authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, status);
  }
}

async function checkDiscovery(rpc: Rpc) {
  const direct = await rpc("tools/call", {
    name: "get_version_info",
    arguments: {},
  });
  assert.equal(direct.result?.resultType, "complete");
  assert.equal(direct.result.structuredContent.message, "tailscale-mcp-server");
  assert.match(direct.result.structuredContent.version, /^\d+\.\d+\.\d+/);
  const discovery = await rpc("server/discover");
  assert(discovery.result?.resultType, JSON.stringify(discovery));
}

async function checkMethodMismatch(url: URL, version: string) {
  const bad = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Mcp-Method": "tools/list",
      "Mcp-Protocol-Version": version,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: {
        _meta: protocolMeta(version),
        name: "get_version_info",
        arguments: {},
      },
    }),
  });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, -32020);
}

async function initializeLegacy(rpc: Rpc) {
  const init = await rpc("initialize", {
    protocolVersion: legacy,
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  assert.equal(init.result.protocolVersion, legacy);
  await rpc("notifications/initialized", {}, true);
}

async function checkTools(rpc: Rpc) {
  const listing = await rpc("tools/list");
  assert(
    listing.result.tools.some(
      (t: { name: string }) => t.name === "list_devices",
    ),
  );
  const call = (name: string, args = {}) =>
    rpc("tools/call", { name, arguments: args });
  const devices = await call("list_devices");
  assert.equal(devices.result.structuredContent.devices[0].id, "fixture");
  assert.equal(
    (await call("device_action", { deviceId: "fixture", action: "delete" }))
      .result.isError,
    true,
  );
  assert.equal((await call("manage_routes")).result.isError, true);
  const unknown = await call("unknown");
  assert(unknown.error || unknown.result.isError);
}

async function checkQuota(url: URL) {
  let status = 0;
  for (let i = 0; i <= 120 && status !== 429; i++) {
    const response = await fetch(url);
    status = response.status;
    await response.text();
  }
  assert.equal(status, 429);
  assert.equal((await fetch(new URL("/health", url))).status, 200);
}

async function check(mode: Mode, version: string) {
  const url = await fixtureUrl();
  const child = startServer(mode, url);
  try {
    const rpc = createRpc(child, mode, url, version);
    if (mode === "http") {
      await waitForHealth(url);
      await checkAccess(url);
    }
    if (version === legacy) {
      await initializeLegacy(rpc);
    } else {
      await checkDiscovery(rpc);
      if (mode === "http") await checkMethodMismatch(url, version);
    }
    await checkTools(rpc);
    if (mode === "http" && version !== legacy) await checkQuota(url);
    console.log(mode, version, "passed");
  } finally {
    child.kill();
    await child.exited;
  }
}
try {
  for (const version of [legacy, "2026-07-28"]) {
    await check("stdio", version);
    await check("http", version);
  }
  assert.deepEqual(requests, Array(4).fill("GET /api/v2/tailnet/-/devices"));
} finally {
  await upstream.stop(true);
  rmSync(cwd, { recursive: true, force: true });
}
