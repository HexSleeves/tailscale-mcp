import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import express from "express";
import { createMcpServer } from "../../app/create-server.js";
import type { AppConfig } from "../../config/env.js";
import type { AppLogger } from "../../observability/logger.js";
import { createHttpAuthMiddleware } from "../../security/auth.js";
import { createRateLimitMiddleware } from "../../security/rate-limit.js";
import { TailscaleService } from "../../tailscale/service.js";

export function createHttpApp({
  config,
  logger,
  tailscale,
}: {
  config: AppConfig;
  logger: AppLogger;
  tailscale: TailscaleService;
}): express.Express {
  const app = express();

  app.disable("x-powered-by");
  app.use(createRateLimitMiddleware());
  app.use("/mcp", createHttpAuthMiddleware(config));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  const onerror = (error: Error) =>
    logger.error("HTTP MCP handler error", error);
  const handle = toNodeHandler(
    createMcpHandler(() => createMcpServer({ config, logger, tailscale }), {
      legacy: "stateless",
      onerror,
    }),
    { onerror },
  );
  app.post("/mcp", express.json({ limit: "1mb" }), async (req, res) => {
    await handle(req, res, req.body);
  });

  app.get("/mcp", (_req, res) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed" },
      id: null,
    });
  });

  app.delete("/mcp", (_req, res) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed" },
      id: null,
    });
  });

  return app;
}

export async function startHttpTransport({
  config,
  logger,
}: {
  config: AppConfig;
  logger: AppLogger;
}): Promise<void> {
  const tailscale = await TailscaleService.create({ config, logger });
  const app = createHttpApp({ config, logger, tailscale });

  await new Promise<void>((resolve, reject) => {
    const server = app.listen(
      config.MCP_HTTP_PORT,
      config.MCP_HTTP_BIND_HOST,
      () => {
        logger.info("HTTP transport listening", {
          host: config.MCP_HTTP_BIND_HOST,
          port: config.MCP_HTTP_PORT,
        });
        resolve();
      },
    );
    server.on("error", reject);
  });
}
