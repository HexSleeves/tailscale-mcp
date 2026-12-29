import { z } from "zod";
import { jsonContent, toMcpError } from "../../observability/errors.js";
import { requireRisk } from "../../security/scopes.js";
import { epochNanos, taildropSchema } from "../../tailscale/taildrop.js";
import { DeviceSummarySchema, normalizeDevice } from "../schemas/tailscale.js";
import type { ServerWithTools, ToolContext } from "./types.js";

const count = z.int().nonnegative();
const routeList = z
  .array(z.string())
  .nullish()
  .transform((routes) => routes ?? []);
const id = z.string().trim().min(1);
const party = z.object({
  id: z.string().optional(),
  type: z.string().optional(),
  displayName: z.string().optional(),
  name: z.string().optional(),
  property: z.string().optional(),
});
const event = z.object({
  eventTime: z.string(),
  action: z.string(),
  actor: party.optional(),
  target: party.optional(),
});
const day = 86400000;
const dayNanos = 86_400_000_000_000n;
// epochNanos keeps nine fraction digits; longer input would be checked
// against a truncated value but sent upstream in full.
const timestamp = z.iso
  .datetime({ offset: true })
  .regex(
    /^[^.]*(\.\d{1,9}(?!\d))?[^.]*$/,
    "Use at most nine fractional digits",
  );

export function registerDiagnostics(
  server: ServerWithTools,
  context: ToolContext,
) {
  const svc = context.tailscale;
  function read<I extends z.ZodRawShape, O extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: z.ZodObject<I>,
    outputSchema: z.ZodObject<O>,
    run: (input: z.output<z.ZodObject<I>>) => Promise<z.input<z.ZodObject<O>>>,
  ) {
    server.registerTool(
      name,
      {
        description,
        inputSchema,
        outputSchema,
        annotations: { readOnlyHint: true },
      },
      async (input) => {
        try {
          requireRisk(context.config, "read");
          const result = outputSchema.parse(await run(input));
          return { structuredContent: result, content: jsonContent(result) };
        } catch (error) {
          return toMcpError(error);
        }
      },
    );
  }

  read(
    "get_taildrop_status",
    "Inspect verified local Taildrop destinations and the last successful file sharing change in the audit window. Historical evidence can be stale.",
    z.object({
      lookbackDays: z.int().min(1).max(7).default(1),
      daysAgo: z.int().min(0).max(89).default(0),
      offset: z.int().min(0).max(2147483647).default(0),
      limit: z.int().min(1).max(500).default(100),
    }),
    taildropSchema,
    ({ lookbackDays, daysAgo, offset, limit }) =>
      svc.getTaildropStatus(lookbackDays, daysAgo, offset, limit),
  );

  read(
    "tailnet_health",
    "Count REST devices by reported connectivity and authorization.",
    z.object({}),
    z.object({
      total: count,
      online: count,
      offline: count,
      unknown: count,
      unauthorized: count,
    }),
    async () => {
      const devices = await svc.listDevices({ includeRoutes: true });
      return {
        total: devices.length,
        online: devices.filter((d) => d.online === true).length,
        offline: devices.filter((d) => d.online === false).length,
        unknown: devices.filter((d) => d.online === undefined).length,
        unauthorized: devices.filter((d) => d.authorized === false).length,
      };
    },
  );

  read(
    "diagnose_device",
    "Inspect one device and identify advertised routes awaiting approval.",
    z.object({ deviceId: id }),
    z.object({
      device: DeviceSummarySchema,
      pendingRoutes: z.array(z.string()),
      findings: z.array(z.string()),
    }),
    async ({ deviceId }) => {
      const [device, routes] = await Promise.all([
        svc.getDevice(deviceId),
        svc.api.getDeviceRoutes(deviceId),
      ]);
      if (!routes.success)
        throw new Error(routes.error ?? "Route lookup failed");
      const { advertisedRoutes, enabledRoutes } = z
        .object({
          advertisedRoutes: routeList,
          enabledRoutes: routeList,
        })
        .parse(routes.data);
      const pendingRoutes = advertisedRoutes.filter(
        (r) => !enabledRoutes.includes(r),
      );
      const findings = [];
      if (device.online === false) findings.push("Device reports offline");
      if (device.authorized === false)
        findings.push("Device needs authorization");
      if (pendingRoutes.length)
        findings.push("Advertised routes are not enabled");
      return {
        device: { ...device, advertisedRoutes, enabledRoutes },
        pendingRoutes,
        findings,
      };
    },
  );

  read(
    "list_local_peers",
    "List peers visible to the local CLI. This view is partial.",
    z.object({}),
    z.object({
      source: z.literal("cli"),
      complete: z.literal(false),
      devices: z.array(DeviceSummarySchema),
    }),
    async () => {
      const peers = await svc.cli.listDevices();
      if (!peers.success || !peers.data)
        throw new Error(peers.error ?? "Local peers unavailable");
      return {
        source: "cli" as const,
        complete: false as const,
        devices: peers.data.map(normalizeDevice),
      };
    },
  );

  read(
    "validate_policy",
    "Submit proposed HuJSON to Tailscale validation without saving it.",
    z.object({ policy: id }),
    z.object({ valid: z.boolean(), details: z.unknown() }),
    async ({ policy }) => {
      // An array body runs tests against the stored policy instead of
      // validating the proposal.
      if (firstToken(policy) !== "{")
        throw new Error("Policy must be a HuJSON object");
      const result = await svc.api.validateACL(policy);
      if (!result.success)
        throw new Error(result.error ?? "Policy validation failed");
      const details = result.data === "" ? {} : (result.data ?? {});
      return { valid: policyPassed(details), details };
    },
  );

  read(
    "preview_device_tags",
    "Compare a proposed replacement tag list with current tags without applying it.",
    z.object({
      deviceId: id,
      tags: z.array(z.string().regex(/^tag:[a-zA-Z][a-zA-Z0-9-]*$/)),
    }),
    z.object({
      current: z.array(id),
      added: z.array(id),
      removed: z.array(id),
    }),
    async ({ deviceId, tags }) => {
      const current = (await svc.getDevice(deviceId)).tags;
      return {
        current,
        added: [...new Set(tags)].filter((t) => !current.includes(t)),
        removed: current.filter((t) => !tags.includes(t)),
      };
    },
  );

  read(
    "configuration_history",
    "Read recent configuration audit events in an inclusive RFC3339 window of up to one day.",
    z.object({
      start: timestamp,
      end: timestamp,
      limit: z.int().min(1).max(500).default(50),
    }),
    z.object({ events: z.array(event), total: count }),
    async ({ start, end, limit }) => {
      const duration = epochNanos(end) - epochNanos(start);
      if (duration <= 0n || duration > dayNanos)
        throw new Error("Choose a positive interval of up to 24 hours");
      const result = await svc.api.configurationLogs(start, end);
      if (!result.success)
        throw new Error(result.error ?? "Audit log unavailable");
      const { logs } = z.object({ logs: z.array(event) }).parse(result.data);
      return { events: logs.slice(-limit), total: logs.length };
    },
  );

  read(
    "device_key_expiry",
    "Report expired or soon expiring device keys and count missing expiry data.",
    z.object({ days: z.int().min(0).max(365).default(30) }),
    z.object({
      keys: z.array(
        z.object({ deviceId: id, expires: z.string(), expired: z.boolean() }),
      ),
      disabled: count,
      unknown: count,
    }),
    async ({ days }) => {
      const devices = await svc.listDevices({ includeRoutes: true });
      const now = Date.now();
      let disabled = 0;
      let unknown = 0;
      const keys = [];
      for (const device of devices) {
        if (device.keyExpiryDisabled) {
          disabled++;
          continue;
        }
        const expires = device.expires;
        if (!expires || !Number.isFinite(Date.parse(expires))) {
          unknown++;
          continue;
        }
        const time = Date.parse(expires);
        if (time <= now + days * day)
          keys.push({ deviceId: device.id, expires, expired: time <= now });
      }
      keys.sort((a, b) => Date.parse(a.expires) - Date.parse(b.expires));
      return { keys, disabled, unknown };
    },
  );
}

const PolicyVerdictSchema = z.object({
  message: z.string().optional(),
  valid: z.boolean().optional(),
  errors: z.array(z.unknown()).optional(),
  data: z
    .array(
      z.object({
        errors: z.array(z.unknown()).optional(),
        warnings: z.array(z.unknown()).optional(),
      }),
    )
    .optional(),
});

// HTTP 200 can carry a failure message even when individual tests omit errors.
function policyPassed(details: unknown): boolean {
  const verdict = PolicyVerdictSchema.safeParse(details);
  if (!verdict.success) return false;
  const { message, valid, errors, data } = verdict.data;
  if (
    valid === false ||
    errors?.length ||
    data?.some((test) => test.errors?.length)
  )
    return false;
  if (!message) return true;
  return (
    message === "warnings" && !!data?.some((test) => test.warnings?.length)
  );
}

function firstToken(hujson: string): string | undefined {
  return hujson.replace(/\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\//gy, "")[0];
}
