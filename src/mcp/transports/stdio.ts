import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  createMcpServer,
  type ServerFactoryContext,
} from "../../app/create-server.js";

export function startStdioTransport(context: ServerFactoryContext) {
  return serveStdio(() => createMcpServer(context), {
    legacy: "serve",
    onerror: (error) => context.logger.error("stdio server error", error),
  });
}
