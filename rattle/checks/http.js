import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { Agent, request } from "node:http";
import { connect } from "node:net";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  api,
  call,
  clientInfo,
  executable,
  httpServer,
  modern,
  pin,
  token,
} from "./harness.js";

const authorization = `Bearer ${token}`;
const headers = { authorization, "content-type": "application/json" };

function rpc(url, name, args, id = 1) {
  return fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  }).then((response) => response.json());
}

async function raw(port, lines) {
  const socket = connect({
    port,
    host: "127.0.0.1",
    signal: AbortSignal.timeout(5000),
  });
  await once(socket, "connect");
  socket.write(`${lines.join("\r\n")}\r\n\r\n`);
  let data = "";
  for await (const chunk of socket) data += chunk;
  return Number(data.split(" ")[1]);
}

test("keep-alive authenticates each request and closes on rejection", async (t) => {
  const { url } = await httpServer(t);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  async function ping(auth) {
    const req = request(url, {
      method: "POST",
      headers: { ...headers, authorization: auth },
      agent,
    });
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    const [res] = await once(req, "response");
    res.resume();
    await once(res, "end");
    return [res.statusCode, req.reusedSocket, res.headers.connection];
  }
  assert.deepEqual(await ping(authorization), [200, false, "keep-alive"]);
  assert.deepEqual(await ping("Bearer invalid"), [401, true, "close"]);
});

test("the modern SDK can discover, call tools, use resource URIs and get prompts over HTTP", async (t) => {
  const mock = await api(t, () => ({ devices: [{ id: "router" }] }));
  const { url, port } = await httpServer(t, mock.env);
  assert.equal(
    spawnSync(executable, ["--healthcheck", "--port", String(port)], {
      env: {},
    }).status,
    0,
  );
  const client = new Client(clientInfo, pin);
  t.after(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization } },
    }),
  );
  assert.equal((await client.listTools()).tools.length, 25);
  assert.equal((await call(client, "list_devices")).total, 1);
  const { contents } = await client.readResource({
    uri: "tailscale://devices",
  });
  assert.equal(JSON.parse(contents[0].text).devices[0].id, "router");
  const { messages } = await client.getPrompt({
    name: "diagnose_tailnet_connectivity",
  });
  assert.match(messages[0].content.text, /read-only/);
});

test("host, exact browser origin, bearer and framing checks precede body parsing", async (t) => {
  const origin = "https://app.example.ts.net";
  const { url, port } = await httpServer(t, {
    MCP_ALLOWED_ORIGINS: origin,
    MCP_ALLOWED_HOSTS: "trusted.test",
  });
  const preflight = await fetch(url, {
    method: "OPTIONS",
    headers: { origin },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
  assert.match(
    preflight.headers.get("access-control-allow-headers"),
    /Mcp-Name/,
  );
  assert.equal(
    (await fetch(url, { headers: { origin: `${origin}/` } })).status,
    403,
  );
  assert.equal(
    (await fetch(url, { headers: { authorization: `${authorization}!` } }))
      .status,
    401,
  );
  assert.equal((await fetch(url, { headers })).status, 405);
  const post = "POST /mcp HTTP/1.1";
  const host = "Host: trusted.test";
  const auth = `Authorization: ${authorization}`;
  const json = "Content-Type: application/json";
  assert.equal(await raw(port, [post, "Host: x.ts.net.invalid", auth]), 403);
  assert.equal(
    await raw(port, [
      post,
      "Host: x.ts.net",
      auth,
      json,
      "Content-Length: 1048577",
    ]),
    413,
  );
  assert.equal(
    await raw(port, [
      post,
      host,
      auth,
      json,
      "Content-Length: 0",
      "Content-Length: 1",
    ]),
    400,
  );
  assert.equal(await raw(port, [post, host, auth, auth]), 400);
  assert.equal(
    await raw(port, [
      post,
      host,
      auth,
      json,
      "Transfer-Encoding: chunked",
      "Content-Length: 0",
    ]),
    400,
  );
  assert.equal(
    await raw(port, [post, host, auth, "Content-Type: text/plain"]),
    415,
  );
  assert.equal(
    await raw(port, [post, host, `X-Long: ${"a".repeat(33000)}`]),
    431,
  );
});

test("spoofed routing headers and notifications never execute an admin operation", async (t) => {
  const mock = await api(t, () => ({}));
  const { url } = await httpServer(t, {
    ...mock.env,
    TAILSCALE_ALLOWED_TOOL_RISK: "admin",
  });
  const request = {
    jsonrpc: "2.0",
    method: "tools/call",
    params: {
      name: "device_action",
      arguments: { action: "delete", deviceId: "z" },
      _meta: {
        "io.modelcontextprotocol/protocolVersion": modern,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };
  const routing = {
    ...headers,
    "Mcp-Protocol-Version": modern,
    "Mcp-Method": "tools/call",
    "Mcp-Name": "device_action",
  };
  for (const extra of [
    { "Mcp-Name": "list_devices" },
    { "Mcp-Protocol-Version": "2025-11-25" },
  ]) {
    const bad = await fetch(url, {
      method: "POST",
      headers: { ...routing, ...extra },
      body: JSON.stringify({ ...request, id: 1 }),
    });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.code, -32020);
  }
  const notification = await fetch(url, {
    method: "POST",
    headers: routing,
    body: JSON.stringify(request),
  });
  assert.equal(notification.status, 202);
  assert.equal(await notification.text(), "");
  assert.deepEqual(mock.requests, []);
});

test("concurrent reads share one OAuth exchange and retain each request's own response", async (t) => {
  let inFlight = 0;
  let overlap = false;
  const mock = await api(t, async ({ path }) => {
    if (path.endsWith("/oauth/token")) {
      await sleep(20);
      return { access_token: "fresh", expires_in: 3600 };
    }
    if (++inFlight > 1) overlap = true;
    await sleep(30);
    inFlight--;
    if (path.endsWith("/routes"))
      return { advertisedRoutes: [], enabledRoutes: [] };
    return { id: path.split("/").at(-1) };
  });
  const { url } = await httpServer(t, {
    ...mock.env,
    TAILSCALE_OAUTH_CLIENT_ID: "client +",
    TAILSCALE_OAUTH_CLIENT_SECRET: "a&b=?",
  });
  const ids = ["d0", "d1", "d2", "d3"];
  const replies = await Promise.all(
    ids.map((id) => rpc(url, "diagnose_device", { deviceId: id }, id)),
  );
  assert.deepEqual(
    replies.map((reply) => reply.result.structuredContent.device.id),
    ids,
  );
  assert(overlap);
  const [exchange, ...reads] = mock.requests;
  assert.equal(exchange.path, "/api/v2/oauth/token");
  assert.equal(exchange.headers.authorization, undefined);
  assert.equal(
    exchange.headers["content-type"],
    "application/x-www-form-urlencoded",
  );
  assert.deepEqual(Object.fromEntries(new URLSearchParams(exchange.body)), {
    client_id: "client +",
    client_secret: "a&b=?",
  });
  assert.equal(reads.length, 8);
  assert(reads.every((r) => r.headers.authorization === "Bearer fresh"));
});

test("concurrent updates preserve both routes across read-modify-write operations", async (t) => {
  let enabledRoutes = [];
  const mock = await api(t, async ({ method, body }) => {
    if (method === "GET") return { enabledRoutes };
    await sleep(25);
    enabledRoutes = JSON.parse(body).routes;
    return {};
  });
  const { url } = await httpServer(t, {
    ...mock.env,
    TAILSCALE_ALLOWED_TOOL_RISK: "write",
  });
  const routes = ["10.0.0.0/8", "192.168.0.0/16"];
  const replies = await Promise.all(
    routes.map((route, i) =>
      rpc(
        url,
        "manage_routes",
        { deviceId: "gw", action: "enable", routes: [route] },
        i,
      ),
    ),
  );
  assert(
    replies.every((r) =>
      r.result.structuredContent.message.includes("Enabled"),
    ),
  );
  assert.deepEqual(enabledRoutes.sort(), routes);
});

test("the 120 request limit uses the socket address and leaves health checks available", async (t) => {
  const { url, health } = await httpServer(t);
  for (let i = 0; i < 121; i++) {
    const res = await fetch(url, {
      headers: { "X-Forwarded-For": `192.0.2.${i}` },
    });
    assert.equal(res.status, i < 120 ? 401 : 429);
  }
  assert.equal((await fetch(health)).status, 200);
});
