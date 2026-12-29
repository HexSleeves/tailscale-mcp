import { expect, mock, test } from "bun:test";
import { TailscaleService } from "../../tailscale/service.js";
import { connectClient } from "./connect-client.js";
import { makeConfig, silentLogger } from "./helpers.js";

async function service() {
  return TailscaleService.create({
    config: makeConfig(),
    logger: silentLogger,
  });
}

test("network status reports the CLI failure instead of tailnet settings", async () => {
  const svc = await service();
  svc.cli.status = async () => ({ success: false, error: "daemon down" });
  const settings = mock(async () => ({
    success: true,
    data: { fileSharing: true },
  }));
  svc.api.getTailnetSettings = settings;
  const { client, close } = await connectClient(svc);
  try {
    const result = await client.callTool({
      name: "get_network_status",
      arguments: {},
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("daemon down");
    expect(settings).not.toHaveBeenCalled();
  } finally {
    await close();
  }
});

test("REST connectedToControl drives online filters and health counts", async () => {
  const svc = await service();
  svc.api.listDevices = async () => ({
    success: true,
    data: [
      { id: "up", name: "up", connectedToControl: true },
      { id: "down", name: "down", connectedToControl: false },
      { id: "unknown", name: "unknown" },
    ],
  });
  const { client, close } = await connectClient(svc);
  try {
    for (const [online, id] of [
      [true, "up"],
      [false, "down"],
    ] as const) {
      const result = await client.callTool({
        name: "list_devices",
        arguments: { online },
      });
      const { devices } = result.structuredContent as {
        devices: { id: string }[];
      };
      expect(devices.map((d) => d.id)).toEqual([id]);
    }
    const health = await client.callTool({
      name: "tailnet_health",
      arguments: {},
    });
    expect(health.structuredContent).toMatchObject({
      total: 3,
      online: 1,
      offline: 1,
      unknown: 1,
    });
  } finally {
    await close();
  }
});

test("validate_policy fails on HTTP 200 test failures and explicit negative verdicts", async () => {
  const svc = await service();
  const { client, close } = await connectClient(svc);
  try {
    for (const [data, valid] of [
      [{}, true],
      ["", true],
      [{ data: [{ warnings: ["unused tag"] }] }, true],
      [{ message: "warnings", data: [{ warnings: ["unused tag"] }] }, true],
      [{ message: "warnings", data: [{}] }, false],
      [{ message: "warnings", data: [{ warnings: true }] }, false],
      [
        {
          message: "warnings",
          data: [{ warnings: ["unused"], errors: ["denied"] }],
        },
        false,
      ],
      [
        { valid: false, message: "warnings", data: [{ warnings: ["unused"] }] },
        false,
      ],
      [{ message: "test(s) failed" }, false],
      [{ message: "test(s) failed", data: [{}] }, false],
      [{ message: "test(s) failed", data: [{ warnings: ["unused"] }] }, false],
      [
        {
          message: "test(s) failed",
          data: [{ errors: ["want: Drop, got: Accept"] }],
        },
        false,
      ],
      [{ valid: false }, false],
      [{ errors: ["bad"] }, false],
      [["unexpected"], false],
    ] as const) {
      svc.api.validateACL = async () => ({ success: true, data });
      const result = await client.callTool({
        name: "validate_policy",
        arguments: { policy: "{}" },
      });
      expect(
        (result.structuredContent as { valid: boolean }).valid,
        JSON.stringify(data),
      ).toBe(valid);
    }
  } finally {
    await close();
  }
});

test("tailnet summary is complete only when settings supply every field", async () => {
  const svc = await service();
  svc.api.listDevices = async () => ({ success: true, data: [] });
  svc.api.getDNSConfiguration = async () => ({ success: false });
  svc.api.getDNSPreferences = async () => ({ success: false });
  svc.api.getTailnetSettings = async () => ({
    success: true,
    data: { fileSharing: true },
  });
  expect(await svc.getTailnetSummary()).toMatchObject({
    complete: false,
    fileSharing: true,
    unavailable: [
      "name",
      "organization",
      "dns",
      "magicDNS",
      "networkLockEnabled",
    ],
  });

  svc.api.getTailnetSettings = async () => ({
    success: true,
    data: {
      name: "t",
      organization: "o",
      dns: {},
      magicDNSEnabled: true,
      fileSharing: false,
      networkLockEnabled: false,
    },
  });
  expect(await svc.getTailnetSummary()).toMatchObject({
    complete: true,
    unavailable: [],
  });

  svc.api.getTailnetSettings = async () => ({ success: false, error: "403" });
  expect(await svc.getTailnetSummary()).toMatchObject({
    complete: false,
    unavailable: ["settings"],
  });
});

test("validate_policy rejects non-object HuJSON before calling the API", async () => {
  const svc = await service();
  const validate = mock(async () => ({ success: true, data: {} }));
  svc.api.validateACL = validate;
  const { client, close } = await connectClient(svc);
  try {
    for (const [policy, isError] of [
      ["[]", true],
      ["// tests\n[{}]", true],
      ["/* proposal */ {}", false],
    ] as const) {
      const result = await client.callTool({
        name: "validate_policy",
        arguments: { policy },
      });
      expect(result.isError === true, policy).toBe(isError);
    }
    expect(validate).toHaveBeenCalledTimes(1);
  } finally {
    await close();
  }
});

test("configuration_history compares interval bounds at nanosecond precision", async () => {
  const svc = await service();
  const logs = mock(async () => ({ success: true, data: { logs: [] } }));
  svc.api.configurationLogs = logs;
  const { client, close } = await connectClient(svc);
  try {
    for (const [start, end, isError] of [
      ["2026-01-01T00:00:00.000001Z", "2026-01-01T00:00:00.000002Z", false],
      ["2026-01-01T00:00:00.000002Z", "2026-01-01T00:00:00.000002Z", true],
      ["2026-01-01T00:00:00.000001Z", "2026-01-02T00:00:00.000001Z", false],
      ["2026-01-01T00:00:00.000001Z", "2026-01-02T00:00:00.000002Z", true],
      [
        "2026-01-01T00:00:00.000000001Z",
        "2026-01-02T00:00:00.000000001Z",
        false,
      ],
      [
        "2026-01-01T00:00:00.0000000001Z",
        "2026-01-01T00:00:00.0000000002Z",
        true,
      ],
    ] as const) {
      const result = await client.callTool({
        name: "configuration_history",
        arguments: { start, end },
      });
      expect(result.isError === true, `${start} ${end}`).toBe(isError);
    }
    expect(logs).toHaveBeenCalledTimes(3);
  } finally {
    await close();
  }
});

test("local peers keep CLI Tags", async () => {
  const svc = await service();
  svc.cli.listDevices = async () => ({
    success: true,
    data: [{ ID: "peer", HostName: "web", Tags: ["tag:web"] }],
  });
  const { client, close } = await connectClient(svc);
  try {
    const result = await client.callTool({
      name: "list_local_peers",
      arguments: {},
    });
    expect(result.structuredContent).toMatchObject({
      devices: [{ id: "peer", tags: ["tag:web"] }],
    });
  } finally {
    await close();
  }
});

test("tailnet summary marks null or wrong-typed settings unavailable", async () => {
  const svc = await service();
  svc.api.listDevices = async () => ({ success: true, data: [] });
  svc.api.getDNSConfiguration = async () => ({ success: true, data: [] });
  svc.api.getDNSPreferences = async () => ({
    success: true,
    data: { magicDNS: "false" },
  });
  svc.api.getTailnetSettings = async () => ({
    success: true,
    data: {
      name: "t",
      organization: 7,
      dns: null,
      magicDNSEnabled: null,
      fileSharing: false,
      networkLockEnabled: false,
    },
  });
  expect(await svc.getTailnetSummary()).toMatchObject({
    complete: false,
    unavailable: ["organization", "dns", "magicDNS"],
    fileSharing: false,
  });
});

test("DNS configuration and preferences are independent of settings", async () => {
  const svc = await service();
  svc.api.listDevices = async () => ({ success: true, data: [] });
  svc.api.getTailnetSettings = async () => ({
    success: true,
    data: { devicesApprovalOn: true },
  });
  const dns = { preferences: { magicDNS: false }, searchPaths: [] };
  svc.api.getDNSConfiguration = async () => ({ success: true, data: dns });
  const preferences = mock(async () => ({
    success: true,
    data: { magicDNS: true },
  }));
  svc.api.getDNSPreferences = preferences;
  expect(await svc.getTailnetSummary()).toMatchObject({
    dns,
    magicDNS: false,
    complete: false,
    unavailable: ["name", "organization", "fileSharing", "networkLockEnabled"],
  });
  expect(preferences).not.toHaveBeenCalled();
  svc.api.getTailnetSettings = async () => ({
    success: false,
    statusCode: 403,
  });
  svc.api.getDNSConfiguration = async () => ({
    success: false,
    statusCode: 403,
  });
  expect(await svc.getTailnetSummary()).toMatchObject({
    magicDNS: true,
    complete: false,
    unavailable: ["settings"],
  });
});
