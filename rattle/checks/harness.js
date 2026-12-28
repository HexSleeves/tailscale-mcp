import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

export const executable = resolve(
  process.env.RATTLE_SERVER ?? "rattle/bazel-bin/tailscale_mcp",
);
export const token = "loopback".repeat(5);
export const environment = {
  TAILSCALE_API_KEY: "test-key",
  TAILSCALE_API_BASE_URL: "http://127.0.0.1:1",
  TAILSCALE_CLI_PATH: "/nonexistent",
};
export const clientInfo = { name: "fixture", version: "1" };
export const modern = "2026-07-28";
export const pin = { versionNegotiation: { mode: { pin: modern } } };

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

export async function api(t, respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    const call = {
      port: req.socket.remotePort,
      path: req.url,
      method: req.method,
      headers: req.headers,
      body,
    };
    requests.push(call);
    const reply = await respond(call);
    if (reply instanceof Response) {
      res.writeHead(reply.status, Object.fromEntries(reply.headers));
      res.end(await reply.text());
    } else {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(reply));
    }
  });
  const port = await listen(server);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return {
    requests,
    env: { TAILSCALE_API_BASE_URL: `http://127.0.0.1:${port}` },
  };
}

export function cli(t, script) {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "tailscale");
  writeFileSync(`${path}.args`, "");
  writeFileSync(
    path,
    `#!/bin/sh\nset -eu\nprintf "%s\\n" "$@" >> "$0.args"\n${script}`,
    { mode: 0o700 },
  );
  return {
    env: { TAILSCALE_CLI_PATH: path },
    args: () => readFileSync(`${path}.args`, "utf8").split("\n").slice(0, -1),
  };
}

export async function stdio(t, env = {}, options = {}) {
  const client = new Client(clientInfo, options);
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: executable,
      env: { ...environment, ...env },
    }),
  );
  return client;
}

export async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  assert(!result.isError, `${name} failed: ${JSON.stringify(result)}`);
  assert.deepEqual(
    JSON.parse(result.content[0].text),
    result.structuredContent,
  );
  return result.structuredContent;
}

export async function denied(client, name, args, reason) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true, `${name} unexpectedly succeeded`);
  assert.match(result.content[0].text, reason);
  return result.content[0].text;
}

export async function httpServer(t, env = {}) {
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((done) => probe.close(done));
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  const health = new URL("/health", url);
  const child = spawn(executable, ["--http", "--port", String(port)], {
    env: { ...environment, MCP_HTTP_BEARER_TOKEN: token, ...env },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill("SIGKILL");
    await exited;
  });
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) break;
    const res = await fetch(health, { signal: AbortSignal.timeout(500) }).catch(
      () => null,
    );
    if (res?.ok) {
      assert.deepEqual(await res.json(), { status: "ok" });
      return { url, health, port };
    }
    await sleep(20);
  }
  assert.fail("Rattle HTTP server did not start");
}
