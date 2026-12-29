import {
  normalizeDevice,
  type TailnetSummary,
} from "../mcp/schemas/tailscale.js";
import type { TailscaleApiClient } from "./api-client.js";
import type { TailscaleCliClient } from "./cli-client.js";

type RecordValue = Record<string, unknown>;
const stableId = /^T[a-zA-Z0-9]+CNTRL$/;
const capability = "https://tailscale.com/cap/file-sharing";
const originalFields = [
  "name",
  "organization",
  "dns",
  "magicDNS",
  "fileSharing",
  "networkLockEnabled",
] as const;

function record(value: unknown): RecordValue | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as RecordValue;
  return undefined;
}
function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value : undefined;
}
function bool(value: unknown) {
  return typeof value === "boolean" ? value : undefined;
}
function source(
  value: unknown,
  origin: TailnetSummary["sources"][string] = "rest",
) {
  return value === undefined ? "unavailable" : origin;
}

async function localProfile(
  cli: TailscaleCliClient,
  selector: string,
  devices: unknown[],
) {
  const configured = stableId.test(selector);
  if (!configured && !devices.some((row) => record(row)?.isExternal === false))
    return;
  const status = await cli.status().catch(() => undefined);
  const data = status?.success ? record(status.data) : undefined;
  const net = record(data?.CurrentTailnet);
  const self = record(data?.Self);
  const id = text(net?.StableID);
  const node = text(self?.ID);
  if (
    data?.BackendState !== "Running" ||
    self?.Online !== true ||
    !id ||
    !stableId.test(id) ||
    !node
  )
    return;
  // A node shared into another tailnet cannot establish membership there.
  if (
    configured
      ? id !== selector
      : !devices.some((row) => {
          const device = record(row);
          return device?.nodeId === node && device.isExternal === false;
        })
  )
    return;
  return {
    id,
    node,
    name: text(net?.Name),
    magicDNS: bool(net?.MagicDNSEnabled),
    caps: record(self.CapMap),
  };
}

type Profile = Awaited<ReturnType<typeof localProfile>>;
async function lockEnabled(cli: TailscaleCliClient, profile: Profile) {
  if (!profile) return;
  const result = await cli.lockStatus().catch(() => undefined);
  const enabled = result?.success
    ? bool(record(result.data)?.Enabled)
    : undefined;
  if (enabled === undefined) return;
  // Recheck the active account after the separate lock command.
  const after = await localProfile(cli, profile.id, []);
  return after?.node === profile.node ? enabled : undefined;
}

async function organizationTailnet(api: TailscaleApiClient, id?: string) {
  if (!id) return;
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const response = await api.listOrganizationTailnets(cursor);
    const data = response.success ? record(response.data) : undefined;
    if (!Array.isArray(data?.tailnets)) return;
    const match = data.tailnets.map(record).find((row) => row?.id === id);
    if (match) return match;
    cursor = text(data.cursor);
    if (!cursor || seen.has(cursor)) return;
    seen.add(cursor);
  }
  return undefined;
}

function sharing(settings: RecordValue | undefined, profile: Profile) {
  const policy = bool(settings?.fileSharing);
  const available = profile?.caps
    ? Object.hasOwn(profile.caps, capability)
    : undefined;
  return {
    fileSharing: policy,
    fileSharingPolicyEnabled: policy,
    fileSharingAvailable: available,
    sources: {
      fileSharing: source(policy),
      fileSharingPolicyEnabled: source(policy),
      fileSharingAvailable: source(available, "cli"),
    },
  };
}

export async function fileSharingStatus(
  api: TailscaleApiClient,
  cli: TailscaleCliClient,
  selector: string,
) {
  const [settings, inventory] = await Promise.all([
    api.getTailnetSettings(),
    api.listDevices(),
  ]);
  const profile = inventory.success
    ? await localProfile(cli, selector, inventory.data ?? [])
    : undefined;
  return sharing(settings.success ? record(settings.data) : undefined, profile);
}

export async function tailnetSummary(
  api: TailscaleApiClient,
  cli: TailscaleCliClient,
  selector: string,
): Promise<TailnetSummary> {
  const [tailnet, inventory, configuration] = await Promise.all([
    api.getTailnetSettings(),
    api.listDevices(),
    api.getDNSConfiguration(),
  ]);
  if (!inventory.success)
    throw new Error(inventory.error ?? "Failed to list devices");
  const devices = inventory.data ?? [];
  const settings = tailnet.success ? record(tailnet.data) : undefined;
  const dns =
    (configuration.success ? record(configuration.data) : undefined) ??
    record(settings?.dns);
  let magic = bool(record(dns?.preferences)?.magicDNS);
  if (magic === undefined) {
    const preferences = await api.getDNSPreferences();
    magic =
      (preferences.success
        ? bool(record(preferences.data)?.magicDNS)
        : undefined) ?? bool(settings?.magicDNSEnabled);
  }
  const profile = await localProfile(cli, selector, devices);
  const configured = stableId.test(selector);
  const id = configured ? selector : profile?.id;
  const [org, lock] = await Promise.all([
    organizationTailnet(api, id),
    lockEnabled(cli, profile),
  ]);
  const name = text(org?.displayName) ?? text(settings?.name);
  const { sources, ...fileSharing } = sharing(settings, profile);
  const fields = {
    id,
    name: name ?? profile?.name,
    organization: text(settings?.organization),
    organizationId: text(org?.orgId),
    dns,
    magicDNS: magic ?? profile?.magicDNS,
    ...fileSharing,
    networkLockEnabled: lock ?? bool(settings?.networkLockEnabled),
  };
  const unavailable: TailnetSummary["unavailable"] = settings
    ? originalFields.filter((key) => fields[key] === undefined)
    : ["settings"];
  return {
    source: "rest",
    devices: devices.map(normalizeDevice),
    complete: unavailable.length === 0,
    unavailable,
    ...fields,
    sources: {
      devices: "rest",
      ...sources,
      id: source(id, org ? "rest" : configured ? "configured" : "cli"),
      name: source(fields.name, name ? "rest" : "cli"),
      organization: source(fields.organization),
      organizationId: source(fields.organizationId),
      dns: source(dns),
      magicDNS: source(fields.magicDNS, magic === undefined ? "cli" : "rest"),
      networkLockEnabled: source(
        fields.networkLockEnabled,
        lock === undefined ? "rest" : "cli",
      ),
    },
  };
}
