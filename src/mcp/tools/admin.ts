import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { serverInfo } from "../../app/server-info.js";
import { jsonContent, toMcpError } from "../../observability/errors.js";
import { requireRisk } from "../../security/scopes.js";
import { operationInput } from "../schemas/operation-input.js";
import {
  DataOutputSchema,
  MessageOutputSchema,
  TailnetOutputSchema,
} from "../schemas/tool-results.js";

import type { ServerWithTools, ToolContext } from "./types.js";

export function registerAdminTools(
  server: ServerWithTools,
  context: ToolContext,
): void {
  server.registerTool(
    "get_tailnet_info",
    {
      title: "Get Tailnet Info",
      description: "Get detailed information about the configured tailnet.",
      inputSchema: z.object({ includeDetails: z.boolean().default(false) }),
      outputSchema: TailnetOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async (): Promise<CallToolResult> => {
      try {
        requireRisk(context.config, "read");
        const tailnet = await context.tailscale.getTailnetSummary();
        return {
          structuredContent: { tailnet },
          content: jsonContent({ tailnet }),
        };
      } catch (error) {
        return toMcpError(error);
      }
    },
  );

  server.registerTool(
    "manage_file_sharing",
    {
      title: "Manage File Sharing",
      description: "Read or update tailnet file sharing settings.",
      inputSchema: z.object({
        operation: z.enum(["get_status", "enable", "disable"]),
      }),
      outputSchema: DataOutputSchema,
    },
    async (input): Promise<CallToolResult> => {
      try {
        requireRisk(
          context.config,
          input.operation === "get_status" ? "read" : "write",
        );
        const result =
          input.operation === "get_status"
            ? await context.tailscale.api.getTailnetSettings()
            : await context.tailscale.api.setTailnetSettings({
                fileSharing: input.operation === "enable",
              });
        if (!result.success) {
          throw new Error(result.error ?? "File sharing operation failed");
        }
        if (input.operation === "get_status" && result.data == null)
          throw new Error("File sharing response missing");
        const data = result.data ?? {
          message: `File sharing ${input.operation === "enable" ? "enabled" : "disabled"}`,
        };
        return { structuredContent: { data }, content: jsonContent({ data }) };
      } catch (error) {
        return toMcpError(error);
      }
    },
  );

  server.registerTool(
    "manage_exit_nodes",
    {
      title: "Manage Exit Nodes",
      description: "List exit nodes, set local exit node, or advertise routes.",
      inputSchema: operationInput(
        z.object({
          operation: z.enum([
            "list",
            "set",
            "clear",
            "advertise",
            "stop_advertising",
          ]),
          deviceId: z.string().trim().min(1).optional(),
          routes: z.array(z.string().trim().min(1)).min(1).optional(),
        }),
        {
          set: "deviceId",
          advertise: ["deviceId", "routes"],
          stop_advertising: ["deviceId", "routes"],
        },
      ),
      outputSchema: DataOutputSchema,
    },
    async (input): Promise<CallToolResult> => {
      try {
        requireRisk(
          context.config,
          input.operation === "list" ? "read" : "admin",
        );

        if (input.operation === "list") {
          const devices = await context.tailscale.listDevices({
            includeRoutes: true,
          });
          const data = devices.filter((device) => {
            return (
              device.advertisedRoutes.includes("0.0.0.0/0") ||
              device.advertisedRoutes.includes("::/0")
            );
          });
          return {
            structuredContent: { data },
            content: jsonContent({ data }),
          };
        }

        const message =
          input.operation === "clear"
            ? await context.tailscale.cli.setExitNode().then(readCliMessage)
            : input.operation === "set"
              ? await context.tailscale.cli
                  .setExitNode(input.deviceId)
                  .then(readCliMessage)
              : await context.tailscale.manageRoutes(
                  input.deviceId,
                  input.routes,
                  input.operation === "advertise",
                );

        return {
          structuredContent: { data: { message } },
          content: jsonContent({ data: { message } }),
        };
      } catch (error) {
        return toMcpError(error);
      }
    },
  );

  server.registerTool(
    "manage_webhooks",
    {
      title: "Manage Webhooks",
      description: "List, create, test, or delete Tailscale webhooks.",
      inputSchema: operationInput(
        z.object({
          operation: z.enum(["list", "create", "delete", "test"]),
          webhookId: z.string().trim().min(1).optional(),
          config: z.record(z.string(), z.unknown()).optional(),
        }),
        { create: "config", test: "webhookId", delete: "webhookId" },
      ),
      outputSchema: DataOutputSchema,
    },
    async (input): Promise<CallToolResult> => {
      try {
        requireRisk(
          context.config,
          input.operation === "list" ? "read" : "write",
        );
        const result =
          input.operation === "list"
            ? await context.tailscale.api.listWebhooks()
            : input.operation === "create"
              ? await context.tailscale.api.createWebhook(input.config)
              : input.operation === "test" && input.webhookId
                ? await context.tailscale.api.testWebhook(input.webhookId)
                : input.operation === "delete" && input.webhookId
                  ? await context.tailscale.api.deleteWebhook(input.webhookId)
                  : { success: false, error: "webhookId is required" };
        if (!result.success) {
          throw new Error(result.error ?? "Webhook operation failed");
        }
        const data = result.data ?? { message: "Webhook operation completed" };
        return { structuredContent: { data }, content: jsonContent({ data }) };
      } catch (error) {
        return toMcpError(error);
      }
    },
  );

  server.registerTool(
    "manage_device_tags",
    {
      title: "Manage Device Tags",
      description: "Read or update tags for a device.",
      inputSchema: operationInput(
        z.object({
          operation: z.enum([
            "get_tags",
            "set_tags",
            "add_tags",
            "remove_tags",
          ]),
          deviceId: z.string().trim().min(1),
          tags: z.array(z.string().trim().min(1)).optional(),
        }),
        { set_tags: "tags", add_tags: "tags", remove_tags: "tags" },
      ),
      outputSchema: DataOutputSchema,
    },
    async (input): Promise<CallToolResult> => {
      try {
        requireRisk(
          context.config,
          input.operation === "get_tags" ? "read" : "write",
        );
        const device = await context.tailscale.getDevice(input.deviceId);
        if (input.operation === "get_tags") {
          return {
            structuredContent: { data: { tags: device.tags } },
            content: jsonContent({ data: { tags: device.tags } }),
          };
        }

        const nextTags =
          input.operation === "set_tags"
            ? input.tags
            : input.operation === "add_tags"
              ? [...new Set([...device.tags, ...input.tags])]
              : device.tags.filter((tag) => !input.tags.includes(tag));

        const result = await context.tailscale.api.setDeviceTags(
          input.deviceId,
          nextTags,
        );
        if (!result.success) {
          throw new Error(result.error ?? "Device tag operation failed");
        }

        return {
          structuredContent: { data: { tags: nextTags } },
          content: jsonContent({ data: { tags: nextTags } }),
        };
      } catch (error) {
        return toMcpError(error);
      }
    },
  );

  server.registerTool(
    "get_version_info",
    {
      title: "Get Server Version Info",
      description: "Compatibility alias for server version details.",
      inputSchema: z.object({}),
      outputSchema: MessageOutputSchema.extend({ version: z.string() }),
      annotations: { readOnlyHint: true },
    },
    async (): Promise<CallToolResult> => {
      const info = { message: serverInfo.name, version: serverInfo.version };
      return {
        structuredContent: info,
        content: jsonContent(info),
      };
    },
  );
}

function readCliMessage(result: {
  success: boolean;
  data?: string;
  error?: string;
}) {
  if (!result.success) {
    throw new Error(result.error ?? "CLI operation failed");
  }
  return result.data ?? "Operation completed";
}
