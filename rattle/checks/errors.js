import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  api,
  call,
  cli,
  denied,
  environment,
  executable,
  stdio,
} from "./harness.js";

function run(env, input = "", args = []) {
  const result = spawnSync(executable, args, {
    env,
    input,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(result.error);
  return result;
}

test("invalid startup settings fail closed without writing credentials to stdout or stderr", () => {
  for (const env of [
    {},
    { ...environment, MCP_TRANSPORT: "http", MCP_HTTP_BEARER_TOKEN: "short" },
    { ...environment, TAILSCALE_OAUTH_CLIENT_SECRET: "one-sided" },
    { ...environment, TAILSCALE_API_BASE_URL: "http://example.com" },
    { ...environment, TAILSCALE_ALLOWED_TOOL_RISK: "all" },
    { ...environment, TAILSCALE_HTTP_TIMEOUT_MS: "0" },
  ]) {
    const result = run(env);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /one-sided|test-key|short/);
  }
});

test("stdio resynchronizes after malformed and oversized frames without running invalid requests", () => {
  const frames = [
    '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    '{"jsonrpc":"2.0","id":2,"method":"ping","method":"ping"}',
    `${" ".repeat(1024 * 1024 + 3)}{}`,
    '{"jsonrpc":"2.0","id":1.5,"method":"ping"}',
    '{"jsonrpc":"2.0","id":"err","method":"ping","result":{}}',
    '{"jsonrpc":"2.0","id":"ok","method":"ping"}',
  ];
  const result = run(environment, `${frames.join("\n")}\n`);
  assert.equal(result.status, 0);
  const replies = result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    replies.slice(0, -1).map((r) => r.error?.code),
    [-32002, -32700, -32600, -32600, -32600],
  );
  assert.deepEqual(replies.at(-1), { jsonrpc: "2.0", id: "ok", result: {} });
});

test("a malformed device beyond the page fails the entire read while an empty inventory is authoritative", async (t) => {
  const replies = [
    { devices: [{ id: "a" }, {}] },
    { devices: [] },
    new Response("private response", { status: 403 }),
  ];
  const mock = await api(t, () => replies.shift());
  const client = await stdio(t, mock.env);
  await denied(client, "list_devices", { limit: 1 }, /identifier/);
  assert.deepEqual(await call(client, "list_devices"), {
    devices: [],
    source: "rest",
    complete: true,
    total: 0,
    nextOffset: null,
  });
  const error = await denied(client, "list_devices", {}, /403/);
  assert.doesNotMatch(error, /private response|test-key/);
});

test("an OAuth response with no usable lifetime never reaches the API", async (t) => {
  const mock = await api(t, () => ({ access_token: "old", expires_in: 0 }));
  const client = await stdio(t, {
    ...mock.env,
    TAILSCALE_OAUTH_CLIENT_ID: "client",
    TAILSCALE_OAUTH_CLIENT_SECRET: "fixture",
  });
  await denied(client, "list_devices", {}, /OAuth expiry/);
  assert.deepEqual(
    mock.requests.map((r) => r.path),
    ["/api/v2/oauth/token"],
  );
});

test("tokens within the refresh window are refreshed without falling back to the API key on rejection", async (t) => {
  let tokens = 0;
  const mock = await api(t, ({ path }) => {
    if (path.endsWith("/oauth/token")) {
      if (++tokens === 1) return { access_token: "short", expires_in: 60 };
      return new Response("bad-secret", { status: 401 });
    }
    return { devices: [] };
  });
  const client = await stdio(t, {
    ...mock.env,
    TAILSCALE_OAUTH_CLIENT_ID: "local",
    TAILSCALE_OAUTH_CLIENT_SECRET: "bad-secret",
  });
  await call(client, "list_devices");
  const error = await denied(client, "list_devices", {}, /401/);
  assert.doesNotMatch(error, /bad-secret/);
  assert.deepEqual(
    mock.requests.map((r) => r.headers.authorization),
    [undefined, "Bearer short", undefined],
  );
});

test("upstream redirects do not forward a bearer and a failed fetch cannot poison the next response", async (t) => {
  const mock = await api(t, ({ path }) => {
    if (path.endsWith("/devices"))
      return new Response(null, {
        status: 307,
        headers: { location: "/other" },
      });
    return { keys: [] };
  });
  const client = await stdio(t, mock.env);
  await denied(client, "list_devices", {}, /request failed/);
  assert.deepEqual(await call(client, "manage_keys", { operation: "list" }), {
    data: { keys: [] },
  });
  assert.equal(mock.requests.length, 2);
});

test("a 401 evicts the rejected OAuth token without replaying a write", async (t) => {
  let exchanges = 0;
  const mock = await api(t, ({ path, method }) => {
    if (path.endsWith("/oauth/token"))
      return { access_token: `token-${++exchanges}`, expires_in: 3600 };
    if (method === "POST")
      return new Response("truncated", {
        status: 401,
        headers: { "Content-Length": "128", Connection: "close" },
      });
    return { devices: [] };
  });
  const client = await stdio(t, {
    ...mock.env,
    TAILSCALE_OAUTH_CLIENT_ID: "client",
    TAILSCALE_OAUTH_CLIENT_SECRET: "fixture",
    TAILSCALE_ALLOWED_TOOL_RISK: "write",
  });
  await denied(
    client,
    "device_action",
    { deviceId: "z", action: "authorize" },
    /401/,
  );
  await call(client, "list_devices");
  assert.deepEqual(
    mock.requests.map((r) => [r.method, r.headers.authorization]),
    [
      ["POST", undefined],
      ["POST", "Bearer token-1"],
      ["POST", undefined],
      ["GET", "Bearer token-2"],
    ],
  );
});

test("a partial response cannot supply a complete inventory or policy", async (t) => {
  const mock = await api(
    t,
    () => new Response('{"devices":[]}', { status: 206 }),
  );
  const client = await stdio(t, mock.env);
  await denied(client, "list_devices", {}, /request failed/);
  await denied(client, "manage_acl", { operation: "get" }, /request failed/);
});

test("the API and the CLI have independent deadlines, including subprocesses holding pipes", async (t) => {
  const mock = await api(t, async () => {
    await sleep(250);
    return { devices: [] };
  });
  const fake = cli(t, "sleep 0.25 &\necho fixture\n");
  const shortHttp = await stdio(t, {
    ...mock.env,
    ...fake.env,
    TAILSCALE_HTTP_TIMEOUT_MS: "50",
    TAILSCALE_CLI_TIMEOUT_MS: "3000",
  });
  const shortCli = await stdio(t, {
    ...mock.env,
    ...fake.env,
    TAILSCALE_HTTP_TIMEOUT_MS: "3000",
    TAILSCALE_CLI_TIMEOUT_MS: "50",
  });
  await denied(shortHttp, "list_devices", {}, /HTTP request timed out/);
  assert.equal((await call(shortHttp, "get_version")).message, "fixture");
  await denied(shortCli, "get_version", {}, /CLI timed out/);
  assert.equal((await call(shortCli, "list_devices")).total, 0);
});

test("the CLI output budget includes stderr and nonzero exits never expose its contents", async (t) => {
  const fake = cli(
    t,
    'if [ "$1" = version ]; then head -c 16777217 /dev/zero >&2; else echo private-error >&2; exit 1; fi',
  );
  const client = await stdio(t, fake.env);
  await denied(client, "get_version", {}, /16 MiB/);
  const error = await denied(client, "get_network_status", {}, /CLI failed/);
  assert.doesNotMatch(error, /private-error/);
});

test("an oversized API response is discarded before parsing or relaying any content", async (t) => {
  const mock = await api(
    t,
    () => new Response("x".repeat(16 * 1024 * 1024 + 1)),
  );
  const client = await stdio(t, mock.env);
  await denied(client, "manage_acl", { operation: "get" }, /16 MiB/);
});
