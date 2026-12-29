import { z } from "zod";

export const DeviceSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  hostname: z.string().optional(),
  os: z.string().optional(),
  online: z.boolean().optional(),
  authorized: z.boolean().optional(),
  lastSeen: z.string().optional(),
  expires: z.string().optional(),
  keyExpiryDisabled: z.boolean().optional(),
  addresses: z.array(z.string()).default([]),
  advertisedRoutes: z.array(z.string()).default([]),
  enabledRoutes: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
});

export type DeviceSummary = z.infer<typeof DeviceSummarySchema>;

export const inventoryStatus = { source: "rest", complete: true } as const;
export const TailnetSummarySchema = z.object({
  identity: z
    .object({
      tailnetId: z.string().nullable(),
      displayName: z.string().nullable(),
      organizationId: z.string().nullable(),
      organizationName: z.string().nullable(),
      legacyId: z.string().nullable(),
      dnsSuffix: z.string().nullable(),
    })
    .optional(),
  unavailableReasons: z.record(z.string(), z.string()).optional(),
  source: z.literal("rest"),
  complete: z.boolean(),
  unavailable: z.array(
    z.enum([
      "settings",
      "name",
      "organization",
      "dns",
      "magicDNS",
      "fileSharing",
      "networkLockEnabled",
    ]),
  ),
  name: z.string().optional(),
  id: z.string().optional(),
  organizationId: z.string().optional(),
  organization: z.string().optional(),
  sources: z.record(
    z.string(),
    z.enum(["rest", "cli", "configured", "unavailable"]),
  ),
  fileSharingAvailable: z.boolean().optional(),
  fileSharingPolicyEnabled: z.boolean().optional(),
  dns: z.unknown().optional(),
  magicDNS: z.boolean().optional(),
  fileSharing: z.boolean().optional(),
  networkLockEnabled: z.boolean().optional(),
  devices: z.array(DeviceSummarySchema).default([]),
});

export type TailnetSummary = z.infer<typeof TailnetSummarySchema>;

export function normalizeDevice(input: unknown): DeviceSummary {
  if (typeof input === "string") {
    return {
      id: input,
      name: input,
      hostname: input,
      addresses: [],
      advertisedRoutes: [],
      enabledRoutes: [],
      tags: [],
    };
  }

  const value = input && typeof input === "object" ? input : {};
  const record = value as Record<string, unknown>;

  return {
    id: String(record.id ?? record.ID ?? record.name ?? record.HostName ?? ""),
    name: String(record.name ?? record.HostName ?? record.hostname ?? ""),
    hostname:
      typeof record.hostname === "string"
        ? record.hostname
        : typeof record.HostName === "string"
          ? record.HostName
          : undefined,
    os:
      typeof record.os === "string"
        ? record.os
        : typeof record.OS === "string"
          ? record.OS
          : undefined,
    online:
      typeof record.online === "boolean"
        ? record.online
        : typeof record.Online === "boolean"
          ? record.Online
          : typeof record.connectedToControl === "boolean"
            ? record.connectedToControl
            : undefined,
    authorized:
      typeof record.authorized === "boolean" ? record.authorized : undefined,
    expires: typeof record.expires === "string" ? record.expires : undefined,
    keyExpiryDisabled:
      typeof record.keyExpiryDisabled === "boolean"
        ? record.keyExpiryDisabled
        : undefined,
    lastSeen:
      typeof record.lastSeen === "string"
        ? record.lastSeen
        : typeof record.LastSeen === "string"
          ? record.LastSeen
          : undefined,
    addresses: readStringArray(record.addresses ?? record.TailscaleIPs),
    advertisedRoutes: readStringArray(record.advertisedRoutes),
    enabledRoutes: readStringArray(record.enabledRoutes),
    tags: readStringArray(record.tags ?? record.Tags),
  };
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}
