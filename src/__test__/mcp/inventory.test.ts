import { expect, mock, test } from "bun:test";
import { TailscaleService } from "../../tailscale/service.js";
import { connectClient } from "./connect-client.js";
import { makeConfig, sampleDevice, silentLogger } from "./helpers.js";

test("inventory tools and resources surface API errors without consulting the CLI", async () => {
  const service = await TailscaleService.create({
    config: makeConfig(),
    logger: silentLogger,
  });
  service.api.getDNSConfiguration = async () => ({ success: false });
  service.api.getDNSPreferences = async () => ({ success: false });
  service.api.getTailnetSettings = async () => ({
    success: true,
    data: { name: "test" },
  });
  const cli = mock(async () => ({ success: true, data: [sampleDevice] }));
  service.cli.listDevices = cli;
  const { client, close } = await connectClient(service);
  try {
    for (const error of [
      "HTTP 401",
      "HTTP 403",
      "HTTP 429",
      "HTTP 503",
      "invalid JSON",
    ]) {
      service.api.listDevices = async () => ({ success: false, error });
      for (const name of [
        "list_devices",
        "manage_exit_nodes",
        "get_tailnet_info",
      ]) {
        const result = await client.callTool({
          name,
          arguments: name === "manage_exit_nodes" ? { operation: "list" } : {},
        });
        expect(result.isError, name).toBe(true);
        expect(JSON.stringify(result.content)).toContain(error);
      }
      for (const uri of [
        "tailscale://devices",
        "tailscale://tailnet/summary",
      ]) {
        await expect(client.readResource({ uri })).rejects.toThrow(error);
      }
    }
    expect(cli).not.toHaveBeenCalled();
  } finally {
    await close();
  }
});

test("a failed CLI cannot mask an API failure or produce a successful empty summary", async () => {
  const service = await TailscaleService.create({
    config: makeConfig(),
    logger: silentLogger,
  });
  service.api.getDNSConfiguration = async () => ({ success: false });
  service.api.getDNSPreferences = async () => ({ success: false });
  service.api.getTailnetSettings = async () => ({
    success: false,
    error: "metadata unavailable",
  });
  service.api.listDevices = async () => ({
    success: false,
    error: "API access denied",
  });
  service.cli.listDevices = async () => ({
    success: false,
    error: "CLI missing",
  });
  await expect(service.getTailnetSummary()).rejects.toThrow(
    "API access denied",
  );
});

test("empty REST inventory stays authoritative when local peers exist and settings are unavailable", async () => {
  const svc = await TailscaleService.create({
    config: makeConfig(),
    logger: silentLogger,
  });
  const peers = mock(async () => ({ success: true, data: [sampleDevice] }));
  svc.cli.listDevices = peers;
  svc.api.listDevices = async () => ({ success: true, data: [] });
  svc.api.getDNSConfiguration = async () => ({ success: false });
  svc.api.getDNSPreferences = async () => ({ success: false });
  svc.api.getTailnetSettings = async () => ({
    success: false,
    error: "forbidden",
  });
  const { client, close } = await connectClient(svc);
  try {
    for (const [name, uri] of [
      ["list_devices", "tailscale://devices"],
      ["get_tailnet_info", "tailscale://tailnet/summary"],
    ]) {
      const expected = {
        source: "rest",
        complete: name === "list_devices",
        devices: [],
      };
      const result = await client.callTool({ name, arguments: {} });
      expect(result.structuredContent).toMatchObject(
        name === "list_devices" ? expected : { tailnet: expected },
      );
      const resource = await client.readResource({ uri });
      const content = resource.contents[0];
      if (!("text" in content)) throw new Error("Expected JSON text");
      expect(JSON.parse(content.text)).toMatchObject(expected);
    }
    expect(peers).not.toHaveBeenCalled();
  } finally {
    await close();
  }
});
