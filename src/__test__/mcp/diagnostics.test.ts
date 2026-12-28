import { expect, test } from "bun:test";
import { TailscaleService } from "../../tailscale/service.js";
import { connectClient } from "./connect-client.js";
import { makeConfig, silentLogger } from "./helpers.js";

test("read-only diagnostics use documented API routes and keep local peers separate", async () => {
  const calls: string[] = [];
  const devices = [
    {
      id: "b",
      name: "web2",
      online: true,
      os: "Linux",
      tags: ["tag:web"],
      keyExpiryDisabled: true,
    },
    {
      id: "a",
      name: "web1",
      online: false,
      authorized: false,
      os: "linux",
      tags: ["tag:web"],
      expires: "2020-01-01T00:00:00Z",
    },
    { id: "c", name: "other" },
  ];
  const start = "2026-01-01T00:00:00Z";
  const end = "2026-01-01T01:00:00Z";
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const key = `${req.method} ${url.pathname}`;
      calls.push(key);
      switch (key) {
        case "GET /api/v2/tailnet/-/devices":
          return Response.json({ devices });
        case "GET /api/v2/device/b":
          return Response.json(devices[0]);
        case "GET /api/v2/device/b/routes":
          return Response.json({ enabledRoutes: null });
        case "GET /api/v2/device/a":
          return Response.json(devices[1]);
        case "GET /api/v2/device/a/routes":
          return Response.json({
            advertisedRoutes: ["10.0.0.0/8"],
            enabledRoutes: [],
          });
        case "POST /api/v2/tailnet/-/acl/validate":
          return (await req.text()) === "{}"
            ? Response.json({})
            : Response.json({ message: "invalid policy" }, { status: 400 });
        case "GET /api/v2/tailnet/-/logging/configuration":
          if (
            url.searchParams.get("start") === start &&
            url.searchParams.get("end") === end
          )
            return Response.json({
              logs: [
                {
                  eventTime: start,
                  action: "UPDATE",
                  old: "omitted",
                  target: { name: "web1" },
                },
              ],
            });
      }
      return new Response(null, { status: 404 });
    },
  });
  const service = await TailscaleService.create({
    config: makeConfig({
      TAILSCALE_API_BASE_URL: api.url.origin,
      TAILSCALE_API_KEY: "fixture",
      TAILSCALE_TAILNET: "-",
    }),
    logger: silentLogger,
  });
  service.cli.listDevices = async () => ({
    success: true,
    data: [{ ID: "peer", HostName: "local" }],
  });
  const { client, close } = await connectClient(service, "read");
  try {
    await client.listTools();
    async function call(name: string, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      expect(result.content).toEqual([
        {
          type: "text",
          text: JSON.stringify(result.structuredContent, null, 2),
        },
      ]);
      return result.structuredContent;
    }
    expect(await call("tailnet_health")).toEqual({
      total: 3,
      online: 1,
      offline: 1,
      unknown: 1,
      unauthorized: 1,
    });
    expect(await call("diagnose_device", { deviceId: "a" })).toMatchObject({
      pendingRoutes: ["10.0.0.0/8"],
    });
    expect(await call("diagnose_device", { deviceId: "b" })).toMatchObject({
      pendingRoutes: [],
    });
    expect(await call("list_local_peers")).toMatchObject({
      source: "cli",
      complete: false,
      devices: [{ id: "peer" }],
    });
    expect(
      await call("preview_device_tags", { deviceId: "a", tags: [] }),
    ).toMatchObject({ removed: ["tag:web"] });
    expect(await call("validate_policy", { policy: "{}" })).toMatchObject({
      valid: true,
    });
    expect(
      (
        await client.callTool({
          name: "validate_policy",
          arguments: { policy: "{bad" },
        })
      ).isError,
    ).toBe(true);
    expect(await call("configuration_history", { start, end })).toEqual({
      events: [
        { eventTime: start, action: "UPDATE", target: { name: "web1" } },
      ],
      total: 1,
    });
    expect(await call("device_key_expiry")).toMatchObject({
      keys: [{ deviceId: "a", expired: true }],
      disabled: 1,
      unknown: 1,
    });
    const filter = { query: "WEB", os: "linux", tag: "tag:web", limit: 1 };
    expect(await call("list_devices", filter)).toMatchObject({
      total: 2,
      nextOffset: 1,
      devices: [{ id: "a" }],
      complete: false,
    });
    expect(await call("list_devices", { ...filter, offset: 1 })).toMatchObject({
      nextOffset: null,
      devices: [{ id: "b" }],
    });
    expect(await call("list_devices", { online: false })).toMatchObject({
      total: 1,
      devices: [{ id: "a" }],
    });
    const before = calls.length;
    for (const [name, args] of [
      ["configuration_history", { start: end, end: start }],
      ["list_devices", { limit: 0 }],
      ["preview_device_tags", { deviceId: "a", tags: ["bad"] }],
    ] as const) {
      expect((await client.callTool({ name, arguments: args })).isError).toBe(
        true,
      );
    }
    expect(calls).toHaveLength(before);
    expect(calls.filter((c) => !c.startsWith("GET "))).toEqual(
      Array(2).fill("POST /api/v2/tailnet/-/acl/validate"),
    );
  } finally {
    await close();
    await api.stop(true);
  }
});
