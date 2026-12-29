import { expect, mock, test } from "bun:test";
import { TailscaleService } from "../../tailscale/service.js";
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
async function fixture(selector = "-") {
  const svc = await TailscaleService.create({
    config: makeConfig({ TAILSCALE_TAILNET: selector }),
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
