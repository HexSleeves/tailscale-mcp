import { expect, mock, test } from "bun:test";
import { TailscaleService } from "../../tailscale/service.js";
import { connectClient } from "./connect-client.js";
import { makeConfig, silentLogger } from "./helpers.js";

const profile = {
  BackendState: "Running",
  CurrentTailnet: {
    StableID: "T123CNTRL",
    Name: "Local",
    MagicDNSEnabled: true,
  },
  Self: {
    ID: "n1",
    Online: true,
    CapMap: {
      "https://tailscale.com/cap/file-sharing": [],
      "private-fixture": [],
    },
  },
};
async function fixture(
  selector = "-",
  labels: Parameters<typeof makeConfig>[0] = {},
) {
  const svc = await TailscaleService.create({
    config: makeConfig({ TAILSCALE_TAILNET: selector, ...labels }),
    logger: silentLogger,
  });
  svc.api.getDNSConfiguration = async () => ({
    success: true,
    data: { preferences: { magicDNS: false } },
  });
  svc.api.getTailnetSettings = async () => ({
    success: true,
    data: { fileSharing: false },
  });
  svc.api.listDevices = async () => ({
    success: true,
    data: [{ id: "1", nodeId: "n1", isExternal: false }],
  });
  svc.cli.status = async () => ({ success: true, data: profile });
  svc.cli.lockStatus = async () => ({
    success: true,
    data: { Enabled: false },
  });
  svc.api.listOrganizationTailnets = async () => ({
    success: false,
    statusCode: 403,
  });
  return svc;
}

test("verified CLI and REST keep explicit false and distinguish Taildrop capability", async () => {
  const svc = await fixture();
  const org = mock(async (cursor?: string) => ({
    success: true,
    data:
      cursor === "a+b&c"
        ? {
            tailnets: [
              { id: "T123CNTRL", displayName: "Verified", orgId: "o2CNTRL" },
            ],
          }
        : {
            tailnets: [{ id: "T456CNTRL", displayName: "Other" }],
            cursor: "a+b&c",
          },
  }));
  svc.api.listOrganizationTailnets = org;
  const summary = await svc.getTailnetSummary();
  expect(org).toHaveBeenCalledTimes(2);
  expect(summary).toMatchObject({
    name: "Verified",
    organizationId: "o2CNTRL",
    id: "T123CNTRL",
    magicDNS: false,
    networkLockEnabled: false,
    fileSharingPolicyEnabled: false,
    fileSharingAvailable: true,
    unavailable: ["organization"],
    sources: {
      name: "rest",
      magicDNS: "rest",
      networkLockEnabled: "cli",
      fileSharingAvailable: "cli",
      fileSharingPolicyEnabled: "rest",
    },
  });
  expect(JSON.stringify(summary)).not.toContain("private-fixture");
  expect(await svc.getFileSharingStatus()).toMatchObject({
    fileSharing: false,
    fileSharingAvailable: true,
  });
});

test("an unmatched, shared or unclassified node cannot supply CLI or organization data", async () => {
  for (const row of [
    { nodeId: "n1", isExternal: true },
    { nodeId: "n1" },
    { nodeId: "different", isExternal: false },
  ]) {
    const svc = await fixture();
    svc.api.listDevices = async () => ({ success: true, data: [row] });
    const lock = mock(async () => ({ success: false }));
    const org = mock(async () => ({ success: false }));
    svc.cli.lockStatus = lock;
    svc.api.listOrganizationTailnets = org;
    const t = await svc.getTailnetSummary();
    expect(t.sources).toMatchObject({
      name: "unavailable",
      organizationId: "unavailable",
      networkLockEnabled: "unavailable",
      fileSharingAvailable: "unavailable",
    });
    expect(lock).not.toHaveBeenCalled();
    expect(org).not.toHaveBeenCalled();
  }
});

test("discard a lock result if the active account changes", async () => {
  const svc = await fixture();
  svc.cli.lockStatus = async () => {
    svc.cli.status = async () => ({
      success: true,
      data: { ...profile, Self: { ...profile.Self, ID: "another" } },
    });
    return { success: true, data: { Enabled: true } };
  };
  svc.api.getDNSConfiguration = async () => ({ success: false });
  svc.api.getDNSPreferences = async () => ({ success: false });
  svc.api.getTailnetSettings = async () => ({ success: true, data: {} });
  const t = await svc.getTailnetSummary();
  expect(t).toMatchObject({
    name: "Local",
    magicDNS: true,
    sources: {
      magicDNS: "cli",
      networkLockEnabled: "unavailable",
      fileSharing: "unavailable",
      organizationId: "unavailable",
    },
  });
  expect(t.networkLockEnabled).toBeUndefined();
  expect(t.fileSharingPolicyEnabled).toBeUndefined();
});

test("configured stable ID excludes another profile and pagination stops on repeated cursors", async () => {
  const svc = await fixture("T789CNTRL");
  const org = mock(async () => ({
    success: true,
    data: {
      tailnets: [{ id: "T123CNTRL", displayName: "Wrong" }],
      cursor: "repeat",
    },
  }));
  svc.api.listOrganizationTailnets = org;
  expect(await svc.getTailnetSummary()).toMatchObject({
    id: "T789CNTRL",
    sources: {
      id: "configured",
      name: "unavailable",
      networkLockEnabled: "unavailable",
    },
  });
  expect(org).toHaveBeenCalledTimes(2);
  svc.cli.status = async () => {
    throw new Error("not installed");
  };
  svc.api.listOrganizationTailnets = async () => ({
    success: true,
    data: { tailnets: [{ id: "T789CNTRL", displayName: "Configured" }] },
  });
  expect(await svc.getTailnetSummary()).toMatchObject({
    name: "Configured",
    sources: { id: "rest", fileSharingAvailable: "unavailable" },
  });
  svc.api.listDevices = async () => ({ success: false });
  expect(await svc.getFileSharingStatus()).toMatchObject({
    fileSharing: false,
    sources: { fileSharingAvailable: "unavailable" },
  });
});

test("Taildrop checks verified peers, ignores failed changes and orders audit timestamps", async () => {
  const svc = await fixture();
  const peers = {
    x: { ID: "n2", HostName: "desk", TaildropTarget: 1, secret: "private" },
    y: { ID: "n3", HostName: "phone", TaildropTarget: 5 },
    z: { ID: "n4", TaildropTarget: 9 },
  };
  svc.cli.status = async () => ({
    success: true,
    data: { ...profile, Peer: peers },
  });
  const time = new Date(Date.now() - 60000).toISOString().slice(0, 19);
  const row = (n: number, action: string) => ({
    target: { type: "TAILNET", property: "FILE_SHARING" },
    eventTime: `${time}.00000000${n}Z`,
    action,
    actor: "private",
  });
  svc.api.configurationLogs = async (_start, _end, events) => {
    expect(events).toEqual([
      "TAILNET.ENABLE.FILE_SHARING",
      "TAILNET.DISABLE.FILE_SHARING",
    ]);
    return {
      success: true,
      data: {
        logs: [
          row(2, "DISABLE"),
          { ...row(3, "ENABLE"), error: "failed" },
          row(1, "ENABLE"),
        ],
      },
    };
  };
  const { client, close } = await connectClient(svc, "read");
  try {
    const got = await client.callTool({
      name: "get_taildrop_status",
      arguments: { offset: 1, limit: 1 },
    });
    expect(got.structuredContent).toMatchObject({
      canSendNow: true,
      localCapability: true,
      administrativePolicy: {
        source: "audit",
        enabled: false,
        lastChanged: row(2, "DISABLE").eventTime,
      },
      destinations: {
        total: 3,
        eligible: 1,
        offline: 1,
        ownedByOtherUser: 1,
        nextOffset: 2,
        devices: [{ id: "n3", name: "phone", status: "offline" }],
      },
    });
    expect(JSON.stringify(got)).not.toContain("private");
    const invalid = await client.callTool({
      name: "get_taildrop_status",
      arguments: { daysAgo: 89, lookbackDays: 2 },
    });
    expect(invalid.isError).toBe(true);
  } finally {
    await close();
  }
  svc.api.configurationLogs = async () => ({
    success: true,
    data: { logs: [row(2, "ENABLE"), row(2, "DISABLE")] },
  });
  expect(await svc.getTaildropStatus(1, 0, 0, 1)).toMatchObject({
    administrativePolicy: { enabled: null, reason: "conflictingEvents" },
  });
});

test("Taildrop distinguishes unavailable local data, empty history and failed audit requests", async () => {
  const svc = await fixture();
  svc.api.listDevices = async () => ({
    success: true,
    data: [{ nodeId: "n1", isExternal: true }],
  });
  for (const [code, reason] of [
    [403, "permissionDenied"],
    [503, "temporaryFailure"],
    [404, "unsupported"],
    [200, "noEvents"],
  ] as const) {
    svc.api.configurationLogs = async () => ({
      success: code === 200,
      statusCode: code,
      data: { logs: null },
    });
    expect(await svc.getTaildropStatus(1, 0, 0, 10)).toMatchObject({
      destinations: null,
      canSendNow: null,
      localCapability: null,
      administrativePolicy: { enabled: null, reason },
    });
  }
});

test("identity keeps configured labels distinct from verified organization IDs", async () => {
  const configured = await fixture("-", {
    TAILSCALE_ORGANIZATION_NAME: " Work ",
    TAILSCALE_LEGACY_ID: "legacy",
  });
  configured.cli.status = async () => ({
    success: true,
    data: {
      ...profile,
      CurrentTailnet: {
        ...profile.CurrentTailnet,
        MagicDNSSuffix: "example.ts.net",
      },
    },
  });
  expect(await configured.getTailnetSummary()).toMatchObject({
    identity: {
      tailnetId: "T123CNTRL",
      organizationId: null,
      organizationName: "Work",
      legacyId: "legacy",
      dnsSuffix: "example.ts.net",
      displayName: "Local",
    },
    sources: {
      organization: "configured",
      legacyId: "configured",
      dnsSuffix: "cli",
    },
    unavailableReasons: { organizationId: "permissionDenied" },
  });
});
