import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadConfig } from "../../config/env.js";
import type { AppLogger } from "../../observability/logger.js";
import { TailscaleApiClient } from "../../tailscale/api-client.js";

const logger: AppLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  flush: async () => {},
  close: async () => {},
};

describe("TailscaleApiClient", () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; init?: RequestInit }> = [];

  beforeEach(() => {
    requests.length = 0;
    globalThis.fetch = Object.assign(
      async (...args: Parameters<typeof fetch>): Promise<Response> => {
        const [input, init] = args;
        requests.push({ url: String(input), init });
        return Response.json({
          devices: [],
          advertisedRoutes: [],
          enabledRoutes: [],
        });
      },
      { preconnect: originalFetch.preconnect },
    );
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("requests all device fields when route fields are needed", async () => {
    const client = createClient();

    await client.listDevices({ includeRoutes: true });

    expect(requests[0]?.url).toBe(
      "https://api.tailscale.com/api/v2/tailnet/-/devices?fields=all",
    );
  });

  test("uses default device fields when route fields are not needed", async () => {
    const client = createClient();

    await client.listDevices();

    expect(requests[0]?.url).toBe(
      "https://api.tailscale.com/api/v2/tailnet/-/devices",
    );
  });

  test("only webhook collection operations use the tailnet path", async () => {
    const client = createClient();
    await client.listWebhooks();
    await client.createWebhook({ endpointUrl: "https://example.com" });
    await client.deleteWebhook("id/1");
    await client.testWebhook("id/1");

    expect(
      requests.map(({ url, init }) => [init?.method, new URL(url).pathname]),
    ).toEqual([
      ["GET", "/api/v2/tailnet/-/webhooks"],
      ["POST", "/api/v2/tailnet/-/webhooks"],
      ["DELETE", "/api/v2/webhooks/id%2F1"],
      ["POST", "/api/v2/webhooks/id%2F1/test"],
    ]);
  });

  test("sets device routes with POST because the API replaces enabled routes", async () => {
    const client = createClient();

    await client.setDeviceRoutes("node-1", ["10.0.0.0/16"]);

    expect(requests[0]?.url).toBe(
      "https://api.tailscale.com/api/v2/device/node-1/routes",
    );
    expect(requests[0]?.init?.method).toBe("POST");
    expect(requests[0]?.init?.body).toBe('{"routes":["10.0.0.0/16"]}');
  });
});

test("rejects audit log responses over the size cap", async () => {
  const originalFetch = globalThis.fetch;
  const body = new ReadableStream({
    start(controller) {
      const chunk = new Uint8Array(1024 * 1024);
      for (let i = 0; i < 17; i++) controller.enqueue(chunk);
      controller.close();
    },
  });
  globalThis.fetch = Object.assign(
    async () =>
      new Response(body, { headers: { "content-type": "application/json" } }),
    { preconnect: originalFetch.preconnect },
  );
  try {
    const result = await createClient().configurationLogs("a", "b");
    expect(result).toMatchObject({ success: false });
    expect(result.error).toContain("exceeded");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function createClient(): TailscaleApiClient {
  return new TailscaleApiClient(
    loadConfig({
      TAILSCALE_API_KEY: "tskey-test",
      TAILSCALE_TAILNET: "-",
    }),
    logger,
  );
}
