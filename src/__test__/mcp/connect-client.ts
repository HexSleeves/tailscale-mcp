import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer } from "../../app/create-server.js";
import { makeConfig, makeFakeService, silentLogger } from "./helpers.js";

export async function connectClient(
  tailscale = makeFakeService(),
  risk: "read" | "admin" = "admin",
) {
  const server = await createMcpServer({
    config: makeConfig({ TAILSCALE_ALLOWED_TOOL_RISK: risk }),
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
