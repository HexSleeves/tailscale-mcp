import assert from "node:assert/strict";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";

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
async function check(mode: "stdio" | "http", version: string) {
  const modern = version !== legacy;
  const meta = {
    "io.modelcontextprotocol/protocolVersion": version,
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const url = new URL("/mcp", probe.url);
  await probe.stop(true);
  const child = Bun.spawn(
    [
      resolve(
        process.env.MCP_TEST_BINARY ?? "target/debug/tailscale-mcp-server",
      ),
    ],
    {
      cwd: "/tmp",
      env: {
        DOTENV_CONFIG_PATH: "/dev/null",
        MCP_TRANSPORT: mode,
        MCP_HTTP_BEARER_TOKEN: token,
        MCP_HTTP_PORT: url.port,
        MCP_ALLOWED_ORIGINS: "https://client.test",
        TAILSCALE_API_BASE_URL: upstream.url.origin,
        TAILSCALE_API_KEY: "fixture",
        TAILSCALE_CLI_PATH: "/nonexistent",
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const lines = createInterface({ input: Readable.fromWeb(child.stdout) })[
    Symbol.asyncIterator
  ]();
  let id = 0;
  async function rpc(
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
      return JSON.parse((await lines.next()).value);
    }
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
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
    if (notification) return;
    return JSON.parse(
      text
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5) ?? text,
    );
  }
  try {
    if (mode === "http") {
      for (let i = 0; i < 100; i++) {
        if (
          await fetch(new URL("/health", url)).then(
            (r) => r.ok,
            () => false,
          )
        )
          break;
        await Bun.sleep(25);
      }
      assert.equal((await fetch(url)).status, 401);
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
    if (modern) {
      const direct = await rpc("tools/call", {
        name: "get_version_info",
        arguments: {},
      });
      assert.equal(direct.result?.resultType, "complete");
      assert.equal(
        direct.result.structuredContent.message,
        "tailscale-mcp-server",
      );
      assert.match(direct.result.structuredContent.version, /^\d+\.\d+\.\d+/);
      const discovery = await rpc("server/discover");
      assert(discovery.result?.resultType, JSON.stringify(discovery));
      if (mode === "http") {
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
            params: { _meta: meta, name: "get_version_info", arguments: {} },
          }),
        });
        assert.equal(bad.status, 400);
        assert.equal((await bad.json()).error.code, -32020);
      }
    } else {
      const init = await rpc("initialize", {
        protocolVersion: legacy,
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      });
      assert.equal(init.result.protocolVersion, legacy);
      await rpc("notifications/initialized", {}, true);
    }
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
}
