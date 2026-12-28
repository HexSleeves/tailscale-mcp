import { expect, test } from "bun:test";
import { createMcpHandler } from "@modelcontextprotocol/server";
import Ajv2020 from "ajv/dist/2020.js";
import { createMcpServer } from "../../app/create-server.js";
import { makeConfig, makeFakeService, silentLogger } from "./helpers.js";

test("native input and output schemas compile as 2020-12 and match default device results", async () => {
  const handler = createMcpHandler(() =>
    createMcpServer({
      config: makeConfig(),
      logger: silentLogger,
      tailscale: makeFakeService(),
    }),
  );
  async function rpc(method: string, params = {}) {
    const response = await handler.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    );
    const text = await response.text();
    return JSON.parse(
      text
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5) ?? text,
    ).result;
  }
  const ajv = new Ajv2020({ strict: false });
  const { tools } = await rpc("tools/list");
  expect(tools.length).toBeGreaterThan(0);
  for (const tool of tools) {
    const input = ajv.compile(tool.inputSchema);
    const output = ajv.compile(tool.outputSchema);
    if (tool.name === "list_devices") {
      expect(input({})).toBe(true);
      expect(tool.inputSchema.properties.includeRoutes.default).toBe(false);
      const result = await rpc("tools/call", {
        name: tool.name,
        arguments: {},
      });
      expect(output(result.structuredContent)).toBe(true);
      expect(JSON.parse(result.content[0].text)).toEqual(
        result.structuredContent,
      );
    }
  }
});

test("closing a modern request cancels its active tool", async () => {
  const started = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const handler = createMcpHandler(async () => {
    const server = await createMcpServer({
      config: makeConfig(),
      logger: silentLogger,
      tailscale: makeFakeService(),
    });
    server.registerTool("waiting", {}, async (ctx) => {
      ctx.mcpReq.signal.addEventListener("abort", () => cancelled.resolve(), {
        once: true,
      });
      started.resolve();
      await cancelled.promise;
      return { content: [] };
    });
    return server;
  });
  const controller = new AbortController();
  const version = "2026-07-28";
  const request = new Request("http://localhost/mcp", {
    method: "POST",
    signal: controller.signal,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": version,
      "mcp-method": "tools/call",
      "mcp-name": "waiting",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "waiting",
        arguments: {},
        _meta: {
          "io.modelcontextprotocol/protocolVersion": version,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const pending = handler.fetch(request).catch(() => undefined);
  await started.promise;
  controller.abort();
  await cancelled.promise;
  await pending;
  await handler.close();
});
