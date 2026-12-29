import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod";
import { version } from "../package.json";
import { TailnetSummarySchema } from "../src/mcp/schemas/tailscale.js";
import {
  DevicesOutputSchema,
  TailnetOutputSchema,
} from "../src/mcp/schemas/tool-results.js";
import { taildropSchema } from "../src/tailscale/taildrop.js";

const {
  TAILSCALE_LIVE_TEST,
  TAILSCALE_TAILNET,
  TAILSCALE_API_KEY,
  TAILSCALE_OAUTH_CLIENT_ID,
  TAILSCALE_OAUTH_CLIENT_SECRET,
} = process.env;
if (TAILSCALE_LIVE_TEST !== "1" || !TAILSCALE_TAILNET?.trim()) {
  console.error(
    "Set TAILSCALE_LIVE_TEST=1 and an explicit TAILSCALE_TAILNET to run live checks.",
  );
  process.exit(2);
}

const env: Record<string, string> = {
  TAILSCALE_TAILNET,
  TAILSCALE_ALLOWED_TOOL_RISK: "read",
  TAILSCALE_API_BASE_URL: "https://api.tailscale.com",
  MCP_TRANSPORT: "stdio",
  DOTENV_CONFIG_PATH: process.platform === "win32" ? "NUL" : "/dev/null",
};
if (TAILSCALE_OAUTH_CLIENT_ID && TAILSCALE_OAUTH_CLIENT_SECRET) {
  env.TAILSCALE_OAUTH_CLIENT_ID = TAILSCALE_OAUTH_CLIENT_ID;
  env.TAILSCALE_OAUTH_CLIENT_SECRET = TAILSCALE_OAUTH_CLIENT_SECRET;
} else if (
  TAILSCALE_API_KEY &&
  !TAILSCALE_OAUTH_CLIENT_ID &&
  !TAILSCALE_OAUTH_CLIENT_SECRET
) {
  env.TAILSCALE_API_KEY = TAILSCALE_API_KEY;
} else {
  console.error("Provide a complete OAuth pair or an API key.");
  process.exit(2);
}

const cwd = mkdtempSync(join(tmpdir(), "tailscale-live-"));
const client = new Client({ name: "tailscale-live-check", version });
const npm = process.argv.includes("--npm");
const restOnly = process.argv.includes("--rest-only");
const requireLocal = process.argv.includes("--require-local");
const requireOrganization = process.argv.includes("--require-organization");
if (restOnly) env.TAILSCALE_CLI_PATH = join(cwd, "no-local-cli");
else if (process.env.TAILSCALE_CLI_PATH)
  env.TAILSCALE_CLI_PATH = process.env.TAILSCALE_CLI_PATH;
const exe =
  process.platform === "win32"
    ? "tailscale-mcp-server.exe"
    : "tailscale-mcp-server";
let step = "initialize";
async function call(name: string, args: Record<string, unknown> = {}) {
  step = name;
  const result = await client.callTool({ name, arguments: args });
  assert(!result.isError);
  return result.structuredContent;
}

try {
  await client.connect(
    new StdioClientTransport({
      command: npm ? "node" : resolve("target/debug", exe),
      args: npm ? [resolve("dist/index.js")] : ["--stdio"],
      cwd,
      env,
      stderr: "ignore",
    }),
  );
  assert.equal(client.getServerVersion()?.version, version);
  step = "tools/list";
  const { tools } = await client.listTools();
  assert(tools.some((tool) => tool.name === "get_tailnet_info"));
  const inventory = DevicesOutputSchema.parse(await call("list_devices"));
  assert(inventory.complete && inventory.total === inventory.devices.length);
  const ids = new Set(inventory.devices.map((device) => device.id));
  const health = z
    .object({
      total: z.number(),
      online: z.number(),
      offline: z.number(),
      unknown: z.number(),
    })
    .parse(await call("tailnet_health"));
  assert.equal(health.total, inventory.total);
  assert.equal(health.online + health.offline + health.unknown, health.total);
  const { data } = z
    .object({ data: z.object({ magicDNS: z.boolean() }) })
    .parse(await call("manage_dns", { operation: "get_preferences" }));
  const { tailnet } = TailnetOutputSchema.parse(await call("get_tailnet_info"));
  const { data: sharing } = z
    .object({
      data: z.object({
        fileSharing: z.boolean().optional(),
        fileSharingAvailable: z.boolean().optional(),
        fileSharingPolicyEnabled: z.boolean().optional(),
        sources: z.record(z.string(), z.string()),
      }),
    })
    .parse(await call("manage_file_sharing", { operation: "get_status" }));
  const drop = taildropSchema.parse(await call("get_taildrop_status"));
  assert.equal(drop.localCapability, sharing.fileSharingAvailable ?? null);
  if (restOnly) assert.equal(drop.destinations, null);
  if (requireLocal) {
    assert(drop.destinations);
    assert(drop.destinations.eligible <= drop.destinations.total);
    if (drop.destinations.eligible > 0 && drop.localCapability)
      assert.equal(drop.canSendNow, true);
  }
  if (process.argv.includes("--require-audit"))
    assert(
      drop.administrativePolicy.source === "audit" ||
        drop.administrativePolicy.reason === "noEvents",
    );
  step = "tailscale://tailnet/summary";
  const { contents } = await client.readResource({ uri: step });
  const content = contents[0];
  assert(content && "text" in content);
  const resource = TailnetSummarySchema.parse(JSON.parse(content.text));
  step = "summary consistency";
  for (const summary of [tailnet, resource]) {
    assert.deepEqual(new Set(summary.devices.map((device) => device.id)), ids);
    assert(summary.identity);
    assert.deepEqual(summary.identity, tailnet.identity);
    assert.equal(summary.identity.tailnetId, summary.id ?? null);
    assert.equal(
      summary.identity.organizationId,
      summary.organizationId ?? null,
    );
    assert.deepEqual(summary.unavailableReasons, tailnet.unavailableReasons);
    assert.equal(summary.magicDNS, data.magicDNS);
    assert(!summary.unavailable.includes("magicDNS"));
    assert.equal(summary.complete, summary.unavailable.length === 0);
    assert(
      summary.dns &&
        typeof summary.dns === "object" &&
        !Array.isArray(summary.dns),
    );
    assert(!summary.unavailable.includes("dns"));
    assert.equal(summary.sources.devices, "rest");
    assert.equal(summary.sources.magicDNS, "rest");
    assert.equal(summary.fileSharing, summary.fileSharingPolicyEnabled);
    for (const key of [
      "id",
      "name",
      "organization",
      "organizationId",
      "fileSharing",
      "fileSharingAvailable",
      "fileSharingPolicyEnabled",
      "networkLockEnabled",
    ] as const) {
      assert(summary.sources[key]);
      assert.equal(
        summary.sources[key] === "unavailable",
        summary[key] === undefined,
      );
      assert.equal(summary[key], tailnet[key]);
      assert.equal(summary.sources[key], tailnet.sources[key]);
    }
    for (const key of [
      "fileSharing",
      "fileSharingPolicyEnabled",
      "fileSharingAvailable",
    ] as const) {
      assert.equal(sharing[key], summary[key]);
      assert.equal(sharing.sources[key], summary.sources[key]);
    }
    if (restOnly) assert(!Object.values(summary.sources).includes("cli"));
    if (requireLocal) {
      assert(summary.id && summary.name);
      assert.equal(summary.sources.networkLockEnabled, "cli");
      assert.equal(summary.sources.fileSharingAvailable, "cli");
    }
    if (requireOrganization) {
      assert(summary.organizationId);
      assert.equal(summary.sources.organizationId, "rest");
    }
  }
  console.log(
    `Taildrop destinations ${drop.destinations?.eligible ?? "unknown"}/${drop.destinations?.total ?? "unknown"}, audit ${drop.administrativePolicy.reason ?? drop.administrativePolicy.source}.`,
  );
  console.log(
    `${npm ? "npm" : "Rust"} v${version}: ${tools.length} tools, ${inventory.total} devices. Health, DNS and Taildrop agree. Lock ${tailnet.sources.networkLockEnabled}, capability ${tailnet.sources.fileSharingAvailable}, org ID ${tailnet.sources.organizationId}. Unavailable: ${tailnet.unavailable.join(", ") || "none"}.`,
  );
} catch {
  // Transport errors and assertion diffs can include credentials or device data.
  console.error(
    `Live check failed at ${step}. Check the build, tailnet and read scopes.`,
  );
  process.exitCode = 1;
} finally {
  await client.close();
  rmSync(cwd, { recursive: true, force: true });
}
