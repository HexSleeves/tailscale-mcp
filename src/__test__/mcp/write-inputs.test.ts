import { expect, mock, test } from "bun:test";
import { registerTools } from "../../mcp/tools/index.js";
import {
  CapturingServer,
  makeConfig,
  makeFakeService,
  sampleDevice,
  silentLogger,
} from "./helpers.js";

function setup(risk: "admin" | "read") {
  const server = new CapturingServer();
  const tailscale = makeFakeService();
  const write = mock(async (..._args: unknown[]) => ({
    success: true,
    data: "ok",
  }));
  Object.assign(
    tailscale.api,
    Object.fromEntries(
      [
        "setDNSPreferences",
        "setDNSSearchPaths",
        "setDNSNameservers",
        "updateACL",
        "validateACL",
        "setDeviceTags",
        "createAuthKey",
        "deleteAuthKey",
        "createWebhook",
        "testWebhook",
        "deleteWebhook",
      ].map((name) => [name, write]),
    ),
  );
  Object.assign(tailscale.cli, { setExitNode: write });
  Object.assign(tailscale, {
    manageRoutes: write,
    getDevice: async () => sampleDevice,
  });
  registerTools(server as never, {
    config: makeConfig({ TAILSCALE_ALLOWED_TOOL_RISK: risk }),
    logger: silentLogger,
    tailscale,
  });
  return { server, write };
}

test("invalid operations and missing payloads never write", async () => {
  const { server, write } = setup("admin");
  expect(server.toolNames).not.toContain("manage_network_lock");
  for (const [name, operations] of Object.entries({
    manage_dns: ["set_nameservers", "set_searchpaths", "set_preferences"],
    manage_acl: ["update", "validate"],
    manage_policy_file: ["update", "test_access"],
    manage_keys: ["create", "delete"],
    manage_webhooks: ["create", "delete", "test"],
    manage_exit_nodes: ["set", "advertise", "stop_advertising"],
    manage_device_tags: ["set_tags", "add_tags", "remove_tags"],
  })) {
    for (const operation of operations) {
      expect(
        await server.callTool(name, {
          operation,
          deviceId: operation === "set" ? undefined : "d",
        }),
      ).toMatchObject({ isError: true });
    }
  }
  expect(
    await server.callTool("manage_exit_nodes", {
      operation: "set",
      deviceId: " ",
    }),
  ).toMatchObject({ isError: true });
  expect(
    await server.callTool("manage_routes", {
      action: "enable",
      deviceId: "d",
      routes: [],
    }),
  ).toMatchObject({ isError: true });
  expect(write).not.toHaveBeenCalled();
});

test("explicit false, empty lists and clear require permission and retain their meaning", async () => {
  for (const risk of ["read", "admin"] as const) {
    const { server, write } = setup(risk);
    for (const [name, input] of [
      ["manage_dns", { operation: "set_preferences", magicDNS: false }],
      ["manage_dns", { operation: "set_searchpaths", searchPaths: [] }],
      ["manage_dns", { operation: "set_nameservers", nameservers: [] }],
      [
        "manage_device_tags",
        { operation: "set_tags", deviceId: "d", tags: [] },
      ],
      ["manage_exit_nodes", { operation: "clear" }],
      ["manage_exit_nodes", { operation: "set", deviceId: "d" }],
    ] as const) {
      const result = await server.callTool(name, input);
      if (risk === "read") expect(result).toMatchObject({ isError: true });
      else expect(result).toHaveProperty("structuredContent");
    }
    expect(write.mock.calls).toEqual(
      risk === "read" ? [] : [[false], [[]], [[]], ["d", []], [], ["d"]],
    );
  }
});
