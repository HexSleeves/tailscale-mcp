import { expect, mock, test } from "bun:test";
import { connectClient } from "./connect-client.js";
import { makeFakeService } from "./helpers.js";

const required = [
  ["manage_acl", "update", "aclConfig"],
  ["manage_acl", "validate", "aclConfig"],
  ["manage_dns", "set_preferences", "magicDNS"],
  ["manage_dns", "set_nameservers", "nameservers"],
  ["manage_dns", "set_searchpaths", "searchPaths"],
  ["manage_device_tags", "set_tags", "tags"],
  ["manage_device_tags", "add_tags", "tags"],
  ["manage_device_tags", "remove_tags", "tags"],
  ["manage_exit_nodes", "set", "deviceId"],
  ["manage_exit_nodes", "advertise", "deviceId"],
  ["manage_exit_nodes", "stop_advertising", "deviceId"],
  ["manage_webhooks", "create", "config"],
  ["manage_keys", "create", "keyConfig"],
] as const;

test("missing operation inputs fail before reaching Tailscale", async () => {
  const service = makeFakeService();
  const access = mock((target: typeof service, key: string) =>
    Reflect.get(target, key),
  );
  const { client, close } = await connectClient(
    new Proxy(service, { get: access }),
  );
  try {
    const { tools } = await client.listTools();
    for (const [name, operation, field] of required) {
      const schema = tools.find((tool) => tool.name === name)?.inputSchema;
      expect(schema?.properties).toHaveProperty(field);
      expect(schema?.allOf).toContainEqual({
        if: { properties: { operation: { const: operation } } },
        // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword
        then: { required: [field] },
      });
      const args =
        name === "manage_device_tags"
          ? { operation, deviceId: "node" }
          : { operation };
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, `${name} ${operation}`).toBe(true);
      expect(JSON.stringify(result.content)).toContain(field);
      if (field === "deviceId") {
        for (const deviceId of ["", "  "]) {
          const empty = await client.callTool({
            name,
            arguments: { operation, deviceId },
          });
          expect(empty.isError).toBe(true);
        }
      }
    }
    expect(access).not.toHaveBeenCalled();
  } finally {
    await close();
  }
});

test("explicit false and empty lists reach the requested operation unchanged", async () => {
  const service = makeFakeService();
  const write = mock(async (..._args: unknown[]) => ({ success: true }));
  service.api.setDNSPreferences = write;
  service.api.setDNSNameservers = write;
  service.api.setDNSSearchPaths = write;
  service.api.setDeviceTags = write;
  const { client, close } = await connectClient(service);
  try {
    for (const args of [
      { operation: "set_preferences", magicDNS: false },
      { operation: "set_nameservers", nameservers: [] },
      { operation: "set_searchpaths", searchPaths: [] },
      { operation: "set_tags", deviceId: "node", tags: [] },
    ]) {
      const result = await client.callTool({
        name:
          args.operation === "set_tags" ? "manage_device_tags" : "manage_dns",
        arguments: args,
      });
      expect(result.isError ?? false).toBe(false);
    }
    expect(write.mock.calls).toEqual([[false], [[]], [[]], ["node", []]]);
  } finally {
    await close();
  }
});
