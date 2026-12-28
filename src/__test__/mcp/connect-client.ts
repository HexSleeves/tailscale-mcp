import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../../app/create-server.js";
import { makeConfig, makeFakeService, silentLogger } from "./helpers.js";

export async function connectClient(tailscale = makeFakeService()) {
  const server = await createMcpServer({
    config: makeConfig({ TAILSCALE_ALLOWED_TOOL_RISK: "admin" }),
    logger: silentLogger,
    tailscale,
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return {
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}
