import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../config/env.js";
import { TailscaleService } from "../../tailscale/service.js";
import { connectClient } from "./connect-client.js";
import { silentLogger } from "./helpers.js";

const auth = { TAILSCALE_API_KEY: "tskey-test" };

test("timeouts default to 30 seconds and must fit a positive timer interval", () => {
  const config = loadConfig(auth);
  for (const key of [
    "TAILSCALE_CLI_TIMEOUT_MS",
    "TAILSCALE_HTTP_TIMEOUT_MS",
  ] as const) {
    expect(config[key]).toBe(30_000);
    for (const value of ["0", "-1", "0.5", "2147483648", "invalid"]) {
      expect(() => loadConfig({ ...auth, [key]: value })).toThrow(key);
    }
  }
});

test("CLI timeouts reach status and version callers without fallback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tailscale-cli-"));
  const path = join(dir, "fake-cli");
  try {
    await writeFile(path, "#!/bin/sh\nexec sleep 1\n", { mode: 0o700 });
    const service = await TailscaleService.create({
      config: loadConfig({
        ...auth,
        TAILSCALE_CLI_PATH: path,
        TAILSCALE_CLI_TIMEOUT_MS: "50",
      }),
      logger: silentLogger,
    });
    service.api.getTailnetInfo = async () => ({ success: true, data: {} });
    const { client, close } = await connectClient(service);
    try {
      for (const [name, command] of [
        ["get_network_status", "status"],
        ["get_version", "version"],
      ]) {
        const result = await client.callTool({ name, arguments: {} });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain(
          `tailscale ${command} timed out after 50 ms`,
        );
      }
    } finally {
      await close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the CLI output limit counts stdout and stderr together", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tailscale-cli-"));
  const path = join(dir, "fake-cli");
  try {
    await writeFile(
      path,
      "#!/bin/sh\nhead -c 9000000 /dev/zero\nhead -c 9000000 /dev/zero >&2\n",
      { mode: 0o700 },
    );
    const service = await TailscaleService.create({
      config: loadConfig({ ...auth, TAILSCALE_CLI_PATH: path }),
      logger: silentLogger,
    });
    const result = await service.cli.version();
    expect(result.success).toBe(false);
    expect(result.error).toContain("16 MiB output limit");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("API and OAuth deadlines cover stalled headers and response bodies", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.url.endsWith("/preferences")) {
        await Bun.sleep(500);
        return Response.json({});
      }
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{"));
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    },
  });
  try {
    const env = {
      ...auth,
      TAILSCALE_API_BASE_URL: server.url.origin,
      TAILSCALE_HTTP_TIMEOUT_MS: "75",
    };
    const { api } = await TailscaleService.create({
      config: loadConfig(env),
      logger: silentLogger,
    });
    expect(await api.setDNSPreferences(false)).toMatchObject({
      success: false,
      error: "Tailscale API request timed out after 75 ms",
    });
    expect(await api.listDevices()).toMatchObject({
      success: false,
      error: "Tailscale API request timed out after 75 ms",
    });
    const oauth = await TailscaleService.create({
      config: loadConfig({
        ...env,
        TAILSCALE_OAUTH_CLIENT_ID: "test",
        TAILSCALE_OAUTH_CLIENT_SECRET: "test",
      }),
      logger: silentLogger,
    });
    expect(await oauth.api.listDevices()).toMatchObject({
      success: false,
      error: "OAuth token request timed out after 75 ms",
    });
  } finally {
    await server.stop(true);
  }
});
