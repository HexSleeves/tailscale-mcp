import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { jsonContent, toMcpError } from "../../observability/errors.js";
import { requireRisk } from "../../security/scopes.js";
import { inventoryStatus } from "../schemas/tailscale.js";
import {
  DevicesOutputSchema,
  MessageOutputSchema,
} from "../schemas/tool-results.js";
import type { ServerWithTools, ToolContext } from "./types.js";

const ListDevicesInputSchema = z.object({
  includeRoutes: z.boolean().default(false),
  query: z.string().trim().min(1).optional(),
  tag: z.string().trim().min(1).optional(),
  os: z.string().trim().min(1).optional(),
  online: z.boolean().optional(),
  offset: z.int().nonnegative().default(0),
  limit: z.int().min(1).max(500).optional(),
  includeOffline: z.boolean().default(true),
});

const DeviceActionInputSchema = z.object({
  deviceId: z.string().trim().min(1),
  action: z.enum(["authorize", "deauthorize", "delete", "expire-key"]),
});

const ManageRoutesInputSchema = z.object({
  deviceId: z.string().trim().min(1),
  routes: z.array(z.string().trim().min(1)).min(1),
  action: z.enum(["enable", "disable"]),
});

export function registerDeviceTools(
  server: ServerWithTools,
  context: ToolContext,
): void {
  server.registerTool(
    "list_devices",
    {
      title: "List Devices",
      description: "List devices in the configured Tailscale tailnet.",
      inputSchema: ListDevicesInputSchema,
      outputSchema: DevicesOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async (input): Promise<CallToolResult> => {
      try {
        requireRisk(context.config, "read");
        const query = input.query?.toLowerCase();
        const matches = (await context.tailscale.listDevices(input)).filter(
          (d) =>
            (!input.tag || d.tags.includes(input.tag)) &&
            (!input.os || d.os?.toLowerCase() === input.os.toLowerCase()) &&
            (input.online === undefined || d.online === input.online) &&
            (!query ||
              [d.id, d.name, d.hostname, ...d.addresses, ...d.tags].some(
                (value) => value?.toLowerCase().includes(query),
              )),
        );
        if (input.limit || input.offset)
          matches.sort((a, b) => a.id.localeCompare(b.id));
        const devices = matches.slice(
          input.offset,
          input.limit ? input.offset + input.limit : undefined,
        );
        const end = input.offset + devices.length;
        const visibleDevices = input.includeRoutes
          ? devices
          : devices.map(
              ({ advertisedRoutes, enabledRoutes, ...device }) => device,
            );

        const result = {
          ...inventoryStatus,
          devices: visibleDevices,
          total: matches.length,
          complete: devices.length === matches.length,
          nextOffset: end < matches.length ? end : null,
        };
        return { structuredContent: result, content: jsonContent(result) };
      } catch (error) {
        return toMcpError(error);
      }
    },
  );

  server.registerTool(
    "device_action",
    {
      title: "Device Action",
      description: "Authorize, deauthorize, delete, or expire a device key.",
      inputSchema: DeviceActionInputSchema,
      outputSchema: MessageOutputSchema,
      annotations: { destructiveHint: true },
    },
    async (input): Promise<CallToolResult> => {
      try {
        requireRisk(
          context.config,
          input.action === "delete" || input.action === "deauthorize"
            ? "admin"
            : "write",
        );
        const message = await context.tailscale.deviceAction(
          input.deviceId,
          input.action,
        );
        return {
          structuredContent: { message },
          content: jsonContent({ message }),
        };
      } catch (error) {
        return toMcpError(error);
      }
    },
  );

  server.registerTool(
    "manage_routes",
    {
      title: "Manage Routes",
      description: "Enable or disable advertised routes for a device.",
      inputSchema: ManageRoutesInputSchema,
      outputSchema: MessageOutputSchema,
      annotations: { destructiveHint: false },
    },
    async (input): Promise<CallToolResult> => {
      try {
        requireRisk(context.config, "write");
        const message = await context.tailscale.manageRoutes(
          input.deviceId,
          input.routes,
          input.action === "enable",
        );
        return {
          structuredContent: { message },
          content: jsonContent({ message }),
        };
      } catch (error) {
        return toMcpError(error);
      }
    },
  );
}
