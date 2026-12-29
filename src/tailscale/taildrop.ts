import { z } from "zod";
import type { TailscaleApiClient } from "./api-client.js";
import type { TailscaleCliClient } from "./cli-client.js";
import {
  capability,
  failureReason,
  localProfile,
  record,
  text,
} from "./summary.js";

// Date.parse keeps milliseconds; the audit API accepts nanoseconds.
export function epochNanos(timestamp: string): bigint {
  const fraction = /\.(\d+)/.exec(timestamp);
  const whole = fraction ? timestamp.replace(fraction[0], "") : timestamp;
  const nanos = (fraction?.[1] ?? "").padEnd(9, "0");
  return BigInt(Date.parse(whole)) * 1_000_000n + BigInt(nanos);
}

// Numeric values follow ipnstate.TaildropTargetStatus. Unknown client values stay unknown.
const reasons = [
  "unknown",
  "eligible",
  "noNetworkMap",
  "notRunning",
  "missingCapability",
  "offline",
  "noPeerInfo",
  "unsupportedOS",
  "noPeerAPI",
  "ownedByOtherUser",
] as const;
const count = z.int().nonnegative();
export const taildropSchema = z.object({
  observedAt: z.string(),
  localCapability: z.boolean().nullable(),
  canSendNow: z.boolean().nullable(),
  administrativePolicy: z.object({
    enabled: z.boolean().nullable(),
    source: z.enum(["audit", "unavailable"]),
    lastChanged: z.string().nullable(),
    start: z.string(),
    end: z.string(),
    reason: z.string().optional(),
  }),
  destinations: z
    .object({
      total: count,
      eligible: count,
      offline: count,
      ownedByOtherUser: count,
      nextOffset: count.nullable(),
      devices: z.array(
        z.object({
          id: z.string().nullable(),
          name: z.string().nullable(),
          status: z.enum(reasons),
        }),
      ),
    })
    .nullable(),
  sources: z.object({
    localCapability: z.string(),
    destinations: z.string(),
    administrativePolicy: z.string(),
  }),
  unavailableReasons: z.record(z.string(), z.string()),
});

const eventTime = z.iso.datetime({ offset: true });
export function lastChange(logs: unknown, start: string, end: string) {
  const unavailable = (reason: string) => ({
    source: "unavailable" as const,
    enabled: null,
    lastChanged: null,
    reason,
  });
  if (logs === null) return unavailable("noEvents");
  if (!Array.isArray(logs)) return unavailable("invalidResponse");
  let latest: bigint | undefined;
  let enabled: boolean | null = null;
  let lastChanged: string | null = null;
  const lower = epochNanos(start);
  const upper = epochNanos(end);
  for (const value of logs) {
    const row = record(value);
    const target = record(row?.target);
    if (
      !row ||
      row.error ||
      target?.type !== "TAILNET" ||
      target.property !== "FILE_SHARING" ||
      (row.action !== "ENABLE" && row.action !== "DISABLE")
    )
      continue;
    const time = eventTime.safeParse(row.eventTime);
    if (!time.success || /\.\d{10}/.test(time.data))
      return unavailable("invalidResponse");
    const instant = epochNanos(time.data);
    if (instant < lower || instant > upper) continue;
    const valueEnabled = row.action === "ENABLE";
    if (latest === undefined || instant > latest) {
      latest = instant;
      enabled = valueEnabled;
      lastChanged = time.data;
    } else if (instant === latest && enabled !== valueEnabled) enabled = null;
  }
  if (latest === undefined) return unavailable("noEvents");
  if (enabled === null) return unavailable("conflictingEvents");
  return { source: "audit" as const, enabled, lastChanged };
}

export async function taildropStatus(
  api: TailscaleApiClient,
  cli: TailscaleCliClient,
  selector: string,
  days: number,
  daysAgo: number,
  offset: number,
  limit: number,
) {
  if (days + daysAgo > 90) throw new Error("Choose a window within 90 days");
  const now = Date.now();
  const end = new Date(now - daysAgo * 86400000).toISOString();
  const start = new Date(now - (daysAgo + days) * 86400000).toISOString();
  const [inventory, audit] = await Promise.all([
    api.listDevices(),
    api.configurationLogs(start, end, [
      "TAILNET.ENABLE.FILE_SHARING",
      "TAILNET.DISABLE.FILE_SHARING",
    ]),
  ]);
  const evidence = audit.success
    ? lastChange(record(audit.data)?.logs, start, end)
    : {
        source: "unavailable" as const,
        enabled: null,
        lastChanged: null,
        reason: failureReason(audit.statusCode),
      };
  const profile = inventory.success
    ? await localProfile(cli, selector, inventory.data ?? [])
    : undefined;
  const localCapability = profile?.caps
    ? Object.hasOwn(profile.caps, capability)
    : null;
  const peers = profile?.peers;
  const devices = peers
    ? Object.values(peers)
        .map((value) => {
          const peer = record(value);
          const code = peer?.TaildropTarget;
          const status =
            typeof code === "number" ? (reasons[code] ?? "unknown") : "unknown";
          return {
            id: text(peer?.ID) ?? null,
            name: text(peer?.HostName) ?? text(peer?.DNSName) ?? null,
            status,
          };
        })
        .sort((a, b) => {
          const x = a.id ?? a.name ?? "";
          const y = b.id ?? b.name ?? "";
          return x < y ? -1 : x > y ? 1 : 0;
        })
    : [];
  const eligible = devices.filter((d) => d.status === "eligible").length;
  const destinations = peers
    ? {
        total: devices.length,
        eligible,
        offline: devices.filter((d) => d.status === "offline").length,
        ownedByOtherUser: devices.filter((d) => d.status === "ownedByOtherUser")
          .length,
        devices: devices.slice(offset, offset + limit),
        nextOffset: offset + limit < devices.length ? offset + limit : null,
      }
    : null;
  const canSendNow =
    localCapability === false
      ? false
      : localCapability === null || !destinations
        ? null
        : eligible > 0
          ? true
          : devices.some((d) => d.status === "unknown")
            ? null
            : false;
  const unavailableReasons: Record<string, string> = {};
  const missing = inventory.success
    ? "unavailableOrUnverified"
    : failureReason(inventory.statusCode);
  if (localCapability === null)
    unavailableReasons.localCapability = profile ? "notReported" : missing;
  if (!destinations)
    unavailableReasons.destinations = profile ? "notReported" : missing;
  if (evidence.source === "unavailable")
    unavailableReasons.administrativePolicy = evidence.reason;
  return {
    observedAt: new Date().toISOString(),
    localCapability,
    canSendNow,
    destinations,
    administrativePolicy: { ...evidence, start, end },
    unavailableReasons,
    sources: {
      localCapability: localCapability === null ? "unavailable" : "cli",
      destinations: destinations ? "cli" : "unavailable",
      administrativePolicy: evidence.source,
    },
  };
}
