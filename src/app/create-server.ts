import { McpServer } from "@modelcontextprotocol/server";
import metadata from "../../package.json" with { type: "json" };
import type { AppConfig } from "../config/env.js";
import { registerPrompts } from "../mcp/prompts/index.js";
import { registerResources } from "../mcp/resources/index.js";
import { registerTools } from "../mcp/tools/index.js";
import type { AppLogger } from "../observability/logger.js";
import { TailscaleService } from "../tailscale/service.js";

export interface ServerFactoryContext {
  config: AppConfig;
  logger: AppLogger;
  tailscale?: TailscaleService;
}

export async function createMcpServer({
  config,
  logger,
  tailscale,
}: ServerFactoryContext): Promise<McpServer> {
  const service =
    tailscale ?? (await TailscaleService.create({ config, logger }));

  const server = new McpServer(
    {
      name: metadata.name,
      version: metadata.version,
    },
    {
      capabilities: {
        resources: {},
        prompts: {},
        logging: {},
      },
    },
  );

  const context = { config, logger, tailscale: service };
  registerTools(server, context);
  registerResources(server, context);
  registerPrompts(server);

  return server;
}
