import { expect, test } from "bun:test";
import { version } from "../../../package.json";
import manifest from "../../../server.json";
import { connectClient } from "./connect-client.js";

test("initialize and get_version_info report the package version", async () => {
  const { client, close } = await connectClient();
  try {
    expect(client.getServerVersion()?.version).toBe(version);
    await client.listTools();
    const result = await client.callTool({
      name: "get_version_info",
      arguments: {},
    });
    const info = { message: "tailscale-mcp-server", version };
    expect(result.structuredContent).toEqual(info);
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify(info, null, 2) },
    ]);
  } finally {
    await close();
  }
});

test("registry and npm metadata match the package version", () => {
  expect(manifest.version_detail.version).toBe(version);
  expect(manifest.packages[0].version).toBe(version);
});
