import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { api, call, cli, denied, pin, stdio } from "./harness.js";

const admin = { TAILSCALE_ALLOWED_TOOL_RISK: "admin" };
const write = { TAILSCALE_ALLOWED_TOOL_RISK: "write" };
const node = {
  id: "z",
  name: "gw",
  connectedToControl: false,
  authorized: false,
  expires: "2020-01-01T12:00:00Z",
  tags: ["tag:gateway"],
  advertisedRoutes: ["0.0.0.0/0"],
};
const devices = [
  node,
  {
    ID: "a",
    HostName: "desk",
    OS: "Linux",
    Online: true,
    TailscaleIPs: ["100.67.0.1"],
    keyExpiryDisabled: true,
  },
  { id: "p", name: "printer", expires: "invalid" },
];
const policy = '// preserved\n{"acls": [],}';

test("the executable advertises the entire embedded catalog", async (t) => {
  const reference = JSON.parse(
    readFileSync(new URL("../src/catalog.json", import.meta.url), "utf8"),
  );
  const client = await stdio(t);
  assert.deepEqual(client.getServerVersion(), reference.server);
  assert.deepEqual(await client.listTools(), reference.tools);
  assert.deepEqual(await client.listResources(), reference.resources);
  assert.deepEqual(await client.listResourceTemplates(), reference.templates);
  assert.deepEqual(await client.listPrompts(), reference.prompts);
  assert.equal(
    (await call(client, "get_version_info")).version,
    reference.server.version,
  );
});

test("modern clients can read the four resource forms and render both prompts", async (t) => {
  const mock = await api(t, ({ path }) => {
    if (path.endsWith("/devices")) return { devices };
    if (path.endsWith("/settings")) return { magicDNSEnabled: false };
    if (path.endsWith("/acl")) return new Response(policy);
    return node;
  });
  const client = await stdio(t, mock.env, pin);
  async function read(uri) {
    const {
      contents: [item],
    } = await client.readResource({ uri });
    assert.equal(item.uri, uri);
    return item.text;
  }
  assert.equal(JSON.parse(await read("tailscale://devices")).devices.length, 3);
  assert.equal(
    JSON.parse(await read("tailscale://devices/z%2F1")).device.id,
    "z",
  );
  assert.equal(mock.requests.at(-1).path, "/api/v2/device/z%2F1");
  assert.equal(await read("tailscale://acl/current"), policy);
  const summary = JSON.parse(await read("tailscale://tailnet/summary"));
  assert.equal(summary.magicDNS, false);
  assert.equal(summary.complete, false);
  assert(summary.unavailable.includes("organization"));
  const prompt = await client.getPrompt({
    name: "review_acl_change",
    arguments: { proposedPolicy: policy },
  });
  assert(prompt.messages[0].content.text.endsWith(policy));
  const diagnose = await client.getPrompt({
    name: "diagnose_tailnet_connectivity",
    arguments: { targetDevice: "desk" },
  });
  assert.match(diagnose.messages[0].content.text, /read-only.*Target: desk/);
  await assert.rejects(read("tailscale://devices/%2E%2E"));
  assert.equal(mock.requests.length, 5);
});

test("repeated reads reuse the upstream connection and return fresh data", async (t) => {
  let revision = 0;
  const mock = await api(t, () => ({ devices: [{ id: String(++revision) }] }));
  const client = await stdio(t, mock.env);
  for (const id of ["1", "2"]) {
    const result = await call(client, "list_devices");
    assert.equal(result.devices[0].id, id);
  }
  assert.equal(mock.requests[0].port, mock.requests[1].port);
});

test("inventory uses REST aliases, filters before paging, and only requests routes when needed", async (t) => {
  const mock = await api(t, () => ({ devices }));
  const client = await stdio(t, mock.env);
  const first = await call(client, "list_devices", { limit: 1 });
  assert.equal(first.total, 3);
  assert.equal(first.complete, false);
  assert.equal(first.nextOffset, 1);
  assert.equal(first.devices[0].id, "a");
  assert(!("enabledRoutes" in first.devices[0]));
  const page = await call(client, "list_devices", {
    offset: 1,
    limit: 1,
    includeOffline: false,
  });
  assert.equal(page.total, 2);
  assert.equal(page.nextOffset, null);
  assert.equal(page.devices[0].id, "p");
  const desk = await call(client, "list_devices", {
    os: "linux",
    query: "67.0",
    online: true,
  });
  assert.deepEqual(desk.devices[0].addresses, ["100.67.0.1"]);
  const gateways = await call(client, "list_devices", {
    tag: "tag:gateway",
    includeRoutes: true,
  });
  assert.deepEqual(gateways.devices[0].advertisedRoutes, ["0.0.0.0/0"]);
  assert.equal(mock.requests[0].path, "/api/v2/tailnet/-/devices");
  assert.equal(mock.requests[3].path, "/api/v2/tailnet/-/devices?fields=all");
  assert(
    mock.requests.every((r) => r.headers.authorization === "Bearer test-key"),
  );
});

test("diagnostics distinguish unavailable settings, unknown connectivity and disabled expiry", async (t) => {
  const mock = await api(t, ({ path }) => {
    if (path.endsWith("/settings"))
      return new Response("private", { status: 403 });
    if (path.endsWith("/routes"))
      return {
        advertisedRoutes: ["10.0.0.0/8", "::/0"],
        enabledRoutes: ["::/0"],
      };
    if (path.endsWith("/device/z")) return node;
    return { devices };
  });
  const client = await stdio(t, mock.env);
  const { tailnet } = await call(client, "get_tailnet_info");
  assert.deepEqual(tailnet.unavailable, ["settings"]);
  assert.equal(tailnet.devices.length, 3);
  assert.deepEqual(await call(client, "tailnet_health"), {
    total: 3,
    online: 1,
    offline: 1,
    unknown: 1,
    unauthorized: 1,
  });
  const diagnosis = await call(client, "diagnose_device", { deviceId: "z" });
  assert.deepEqual(diagnosis.pendingRoutes, ["10.0.0.0/8"]);
  assert.equal(diagnosis.findings.length, 3);
  assert.deepEqual(await call(client, "device_key_expiry", { days: 0 }), {
    keys: [{ deviceId: "z", expires: "2020-01-01T12:00:00Z", expired: true }],
    disabled: 1,
    unknown: 1,
  });
  const exits = await call(client, "manage_exit_nodes", { operation: "list" });
  assert.deepEqual(
    exits.data.map((d) => d.id),
    ["z"],
  );
  assert.deepEqual(
    await call(client, "preview_device_tags", {
      deviceId: "z",
      tags: ["tag:proxy", "tag:proxy"],
    }),
    {
      current: ["tag:gateway"],
      added: ["tag:proxy"],
      removed: ["tag:gateway"],
    },
  );
  assert(mock.requests.every((r) => r.method === "GET"));
});

test("configuration history keeps nanosecond precision and excludes raw before/after values", async (t) => {
  const mock = await api(t, () => ({
    logs: [
      { eventTime: "2024-02-29T00:01:00Z", action: "CREATE" },
      {
        eventTime: "2024-02-29T00:02:00Z",
        action: "UPDATE",
        actor: { id: "user", email: "private" },
        target: { property: "policy", oldValue: "sensitive" },
        newValue: "sensitive",
      },
    ],
  }));
  const client = await stdio(t, mock.env);
  const start = "2024-02-29T02:00:00.000000001+02:00";
  const end = "2024-03-01T00:00:00.000000001Z";
  const result = await call(client, "configuration_history", {
    start,
    end,
    limit: 1,
  });
  assert.deepEqual(result, {
    total: 2,
    events: [
      {
        eventTime: "2024-02-29T00:02:00Z",
        action: "UPDATE",
        actor: { id: "user" },
        target: { property: "policy" },
      },
    ],
  });
  assert.equal(
    new URL(mock.requests[0].path, "http://localhost").searchParams.get(
      "start",
    ),
    start,
  );
  await denied(
    client,
    "configuration_history",
    { start, end: "2024-03-01T00:00:00.000000002Z" },
    /24 hours/,
  );
  await denied(
    client,
    "configuration_history",
    { start: "2023-02-29T02:00:00Z", end },
    /argument/,
  );
  assert.equal(mock.requests.length, 1);
});

test("policy validation sends HuJSON unchanged, handles test failures, and never stores a proposal", async (t) => {
  const verdicts = [
    { data: [{ errors: ["denied"] }] },
    { message: "test(s) failed", data: [{}] },
    { message: "warnings", data: [{ warnings: ["unused tag"] }] },
  ];
  const mock = await api(t, () => verdicts.shift());
  const client = await stdio(t, mock.env);
  for (const valid of [false, false, true]) {
    assert.equal(
      (await call(client, "validate_policy", { policy })).valid,
      valid,
    );
  }
  await denied(
    client,
    "validate_policy",
    { policy: "/* tests */ []" },
    /object/,
  );
  assert.equal(mock.requests.length, 3);
  for (const req of mock.requests) {
    assert.equal(req.path, "/api/v2/tailnet/-/acl/validate");
    assert.equal(req.headers["content-type"], "application/hujson");
    assert.equal(req.body, policy);
  }
});

test("risk gates and missing operation fields stop requests before API and CLI access", async (t) => {
  const mock = await api(t, () => ({}));
  const fake = cli(t, "exit 1");
  const env = { ...mock.env, ...fake.env };
  const readOnly = await stdio(t, env);
  const writer = await stdio(t, { ...env, ...write });
  const owner = await stdio(t, { ...env, ...admin });
  const deviceId = "z";
  const routes = ["::/0"];
  for (const [name, args] of [
    ["device_action", { deviceId, action: "authorize" }],
    ["device_action", { deviceId, action: "expire-key" }],
    ["manage_routes", { deviceId, action: "enable", routes }],
    ["manage_routes", { deviceId, action: "disable", routes }],
    ["manage_acl", { operation: "update", aclConfig: {} }],
    ["manage_acl", { operation: "validate", aclConfig: {} }],
    ["manage_policy_file", { operation: "update", policy }],
    ["manage_dns", { operation: "set_preferences", magicDNS: false }],
    ["manage_dns", { operation: "set_nameservers", nameservers: [] }],
    ["manage_dns", { operation: "set_searchpaths", searchPaths: [] }],
    ["manage_file_sharing", { operation: "enable" }],
    ["manage_file_sharing", { operation: "disable" }],
    ["manage_webhooks", { operation: "create", config: {} }],
    ["manage_webhooks", { operation: "delete", webhookId: "a" }],
    ["manage_webhooks", { operation: "test", webhookId: "a" }],
    [
      "manage_device_tags",
      { operation: "add_tags", deviceId, tags: ["tag:x"] },
    ],
    [
      "manage_device_tags",
      { operation: "remove_tags", deviceId, tags: ["tag:x"] },
    ],
    ["manage_device_tags", { operation: "set_tags", deviceId, tags: [] }],
  ]) {
    await denied(readOnly, name, args, /write risk/);
  }
  for (const [name, args] of [
    ["device_action", { deviceId, action: "deauthorize" }],
    ["device_action", { deviceId, action: "delete" }],
    ["manage_keys", { operation: "create", keyConfig: {} }],
    ["manage_keys", { operation: "delete", keyId: "a" }],
    ["manage_exit_nodes", { operation: "set", deviceId }],
    ["manage_exit_nodes", { operation: "clear" }],
    ["manage_exit_nodes", { operation: "advertise", deviceId, routes }],
    ["manage_exit_nodes", { operation: "stop_advertising", deviceId, routes }],
    ["connect_network", {}],
    ["disconnect_network", {}],
  ]) {
    await denied(writer, name, args, /admin risk/);
  }
  for (const [name, operation] of [
    ["manage_acl", "update"],
    ["manage_policy_file", "update"],
    ["manage_keys", "delete"],
    ["manage_dns", "set_preferences"],
    ["manage_device_tags", "remove_tags"],
    ["manage_webhooks", "test"],
    ["manage_exit_nodes", "advertise"],
  ]) {
    await denied(owner, name, { deviceId: "z", operation }, /argument/);
  }
  await denied(
    owner,
    "manage_routes",
    { action: "enable", deviceId: "z", routes: [] },
    /argument/,
  );
  await denied(
    owner,
    "preview_device_tags",
    { deviceId: "z", tags: ["tag:7bad"] },
    /argument/,
  );
  await denied(owner, "list_devices", { limit: 501 }, /argument/);
  await denied(owner, "ping_peer", { target: "--help" }, /Invalid/);
  await denied(owner, "ping_peer", { target: "100.64.300.1" }, /Invalid/);
  await denied(
    owner,
    "connect_network",
    { loginServer: "http://example.com", authKey: "synthetic" },
    /Invalid login server/,
  );
  assert.equal(mock.requests.length, 0);
  assert.deepEqual(fake.args(), []);
});

test("writes preserve false and empty arrays and escape each path segment", async (t) => {
  const mock = await api(t, () => new Response(null, { status: 204 }));
  const client = await stdio(t, {
    ...mock.env,
    ...admin,
    TAILSCALE_TAILNET: "org/a",
  });
  await call(client, "manage_dns", {
    operation: "set_preferences",
    magicDNS: false,
  });
  await call(client, "manage_dns", {
    operation: "set_nameservers",
    nameservers: [],
  });
  await call(client, "manage_file_sharing", { operation: "disable" });
  await call(client, "manage_keys", { operation: "delete", keyId: "id?1" });
  await call(client, "manage_webhooks", {
    operation: "test",
    webhookId: "foo/bar",
  });
  await call(client, "device_action", {
    deviceId: "a#b",
    action: "deauthorize",
  });
  await call(client, "manage_policy_file", { operation: "update", policy });
  await call(client, "manage_acl", {
    operation: "update",
    aclConfig: { acls: [] },
  });
  assert.deepEqual(
    mock.requests.map(({ method, path, body }) => [method, path, body]),
    [
      ["POST", "/api/v2/tailnet/org%2Fa/dns/preferences", '{"magicDNS":false}'],
      ["POST", "/api/v2/tailnet/org%2Fa/dns/nameservers", '{"dns":[]}'],
      ["POST", "/api/v2/tailnet/org%2Fa/settings", '{"fileSharing":false}'],
      ["DELETE", "/api/v2/tailnet/org%2Fa/keys/id%3F1", ""],
      ["POST", "/api/v2/webhooks/foo%2Fbar/test", ""],
      ["POST", "/api/v2/device/a%23b/authorized", '{"authorized":false}'],
      ["POST", "/api/v2/tailnet/org%2Fa/acl", policy],
      ["POST", "/api/v2/tailnet/org%2Fa/acl", '{"acls":[]}'],
    ],
  );
});

test("route and tag merges keep existing entries and reject malformed upstream arrays", async (t) => {
  const mock = await api(t, ({ path, method }) => {
    if (method === "POST") return {};
    if (path.endsWith("/bad/routes")) return { enabledRoutes: [false] };
    if (path.endsWith("/routes")) return { enabledRoutes: ["10.0.0.0/8"] };
    return node;
  });
  const client = await stdio(t, { ...mock.env, ...write });
  const args = { action: "enable", routes: ["::/0", "::/0"] };
  await call(client, "manage_routes", { ...args, deviceId: "z" });
  await call(client, "manage_device_tags", {
    operation: "add_tags",
    deviceId: "z",
    tags: ["tag:blue"],
  });
  await denied(
    client,
    "manage_routes",
    { ...args, deviceId: "bad" },
    /strings/,
  );
  assert.deepEqual(
    mock.requests
      .filter((r) => r.method === "POST")
      .map((r) => [r.path, JSON.parse(r.body)]),
    [
      ["/api/v2/device/z/routes", { routes: ["10.0.0.0/8", "::/0"] }],
      ["/api/v2/device/z/tags", { tags: ["tag:gateway", "tag:blue"] }],
    ],
  );
});

test("tag merges require a device and a complete tag list, including the Tags alias", async (t) => {
  const mock = await api(t, ({ path }) => {
    if (path.endsWith("/missing")) return {};
    if (path.endsWith("/unknown")) return { id: "unknown" };
    if (path.endsWith("/null")) return { id: "null", tags: null };
    return { id: "z", nodeId: "node-z", tags: null, Tags: ["tag:existing"] };
  });
  const client = await stdio(t, { ...mock.env, ...write });
  const tags = ["tag:blue"];
  for (const operation of ["add_tags", "remove_tags"]) {
    await denied(
      client,
      "manage_device_tags",
      { operation, deviceId: "other", tags },
      /Mismatched/,
    );
    for (const deviceId of ["missing", "unknown", "null"]) {
      await denied(
        client,
        "manage_device_tags",
        { operation, deviceId, tags },
        /Missing/,
      );
    }
  }
  assert.deepEqual(
    (await call(client, "preview_device_tags", { deviceId: "node-z", tags }))
      .current,
    ["tag:existing"],
  );
  await call(client, "manage_device_tags", {
    operation: "add_tags",
    deviceId: "z",
    tags,
  });
  assert.deepEqual(
    mock.requests
      .filter((r) => r.method !== "GET")
      .map((r) => [r.path, JSON.parse(r.body)]),
    [["/api/v2/device/z/tags", { tags: ["tag:existing", "tag:blue"] }]],
  );
});

test("permitted mutations reach the expected endpoints at their minimum risk", async (t) => {
  const mock = await api(t, ({ method }) =>
    method === "GET" ? { enabledRoutes: ["10.0.0.0/8"] } : {},
  );
  const writer = await stdio(t, { ...mock.env, ...write });
  const owner = await stdio(t, { ...mock.env, ...admin });
  await call(writer, "device_action", { action: "expire-key", deviceId: "z" });
  const config = { endpointUrl: "https://example.invalid" };
  await call(writer, "manage_webhooks", { operation: "create", config });
  await call(owner, "manage_exit_nodes", {
    operation: "advertise",
    deviceId: "z",
    routes: ["::/0"],
  });
  assert.deepEqual(
    mock.requests.map(({ method, path, body }) => [method, path, body]),
    [
      ["POST", "/api/v2/device/z/expire", ""],
      ["POST", "/api/v2/tailnet/-/webhooks", JSON.stringify(config)],
      ["GET", "/api/v2/device/z/routes", ""],
      ["POST", "/api/v2/device/z/routes", '{"routes":["10.0.0.0/8","::/0"]}'],
    ],
  );
});

test("connect distinguishes omitted flags from explicit false and empty routes", async (t) => {
  const fake = cli(t, "exit 0");
  const client = await stdio(t, { ...fake.env, ...admin });
  await call(client, "connect_network");
  await call(client, "connect_network", {
    acceptRoutes: false,
    acceptDNS: false,
    advertiseRoutes: [],
  });
  assert.deepEqual(fake.args(), [
    "up",
    "up",
    "--accept-routes=false",
    "--accept-dns=false",
    "--advertise-routes=",
  ]);
});

test("the CLI receives separate arguments and reads the auth key from stdin", async (t) => {
  const fake = cli(
    t,
    `case "$1" in
  status) echo '{"Peer":{"key":{"ID":"a","HostName":"desk","Online":true}}}' ;;
  version) echo "1.2.3" ;;
  ping) echo "pong" ;;
  up) test "$(cat)" = "synthetic-auth" && test -z "$(printenv TAILSCALE_API_KEY)" ;;
  down) echo "offline" ;;
  *) exit 3 ;;
esac`,
  );
  const client = await stdio(t, { ...fake.env, ...admin });
  assert.equal(
    (await call(client, "get_network_status")).status.Peer.key.ID,
    "a",
  );
  const peers = await call(client, "list_local_peers");
  assert.equal(peers.complete, false);
  assert.equal(peers.devices[0].name, "desk");
  assert.equal((await call(client, "get_version")).message, "1.2.3");
  assert.equal(
    (await call(client, "ping_peer", { target: "desk", count: 2 })).message,
    "pong",
  );
  await call(client, "connect_network", {
    authKey: "synthetic-auth",
    acceptDNS: true,
    advertiseRoutes: ["::/0"],
  });
  assert.equal((await call(client, "disconnect_network")).message, "offline");
  assert.deepEqual(fake.args(), [
    "status",
    "--json",
    "status",
    "--json",
    "version",
    "ping",
    "--c=2",
    "--timeout=1s",
    "desk",
    "up",
    "--accept-dns",
    "--advertise-routes=::/0",
    "--auth-key=file:/dev/stdin",
    "down",
  ]);
});
