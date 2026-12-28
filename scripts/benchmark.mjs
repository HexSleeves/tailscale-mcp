import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, readFileSync } from "node:fs";
import http from "node:http";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

assert.equal(process.platform, "linux", "RSS sampling requires Linux /proc");
const { values } = parseArgs({
  options: {
    blood: { type: "string" },
    rattle: { type: "string" },
    rust: { type: "string" },
    node: { type: "string" },
    bun: { type: "string" },
  },
});
const commands = new Map();
for (const [name, path] of Object.entries(values)) {
  const file = resolve(path);
  accessSync(file, name === "node" ? constants.R_OK : constants.X_OK);
  commands.set(name, name === "node" ? [process.execPath, file] : [file]);
}
assert(
  commands.size,
  "Pass --node dist/index.js or one or more of --bun, --rust, --blood and --rattle with executable paths",
);

/** @type {Buffer} */
let data;
/** @type {number} */
let delay;
let count = 0;
let active = 0;
let max = 0;
const api = http.createServer((req, res) => {
  assert.equal(req.method, "GET");
  assert.equal(req.url, "/api/v2/tailnet/-/devices");
  count++;
  max = Math.max(max, ++active);
  function send() {
    active--;
    res.setHeader("Content-Type", "application/json");
    res.end(data);
  }
  delay ? setTimeout(send, delay) : send();
});
/** @param {http.Server} server */
async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return address.port;
}
const base = `http://127.0.0.1:${await listen(api)}`;
const token = "a".repeat(48);

/**
 * @param {string} server
 * @param {string} mode
 * @param {number} round
 */
async function test(server, mode, round) {
  const burst = mode === "burst";
  const n = burst ? 25 : 10000;
  const page = mode === "page";
  const workers = burst ? 8 : 1;
  const ids = Array.from({ length: n }, (_, i) =>
    String(i + 1).padStart(6, "0"),
  );
  data = Buffer.from(
    JSON.stringify({
      devices: ids.map((id, i) => ({
        id,
        name: `host-${id}.example.ts.net`,
        hostname: `host-${id}`,
        os: "linux",
        addresses: [`100.64.${Math.floor(i / 256)}.${i % 256}`],
        authorized: true,
      })),
    }),
  );
  delay = burst ? 10 : 0;
  const temp = http.createServer();
  const port = await listen(temp);
  temp.close();
  await once(temp, "close");
  const url = `http://127.0.0.1:${port}`;
  const [exe, ...args] = commands.get(server);
  const child = spawn(exe, [...args, "--http", "--port", String(port)], {
    env: {
      PATH: "/usr/bin",
      DOTENV_CONFIG_PATH: "/dev/null",
      TAILSCALE_API_KEY: "fixture",
      TAILSCALE_API_BASE_URL: base,
      MCP_HTTP_BEARER_TOKEN: token,
      LOG_LEVEL: "error",
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const closed = new Promise((ok) => child.once("close", ok));
  let failure;
  child.on("error", (error) => {
    failure = error;
  });
  /** @param {"VmRSS" | "VmHWM"} key */
  const mem = (key) =>
    Number(
      readFileSync(`/proc/${child.pid}/status`, "utf8")
        .split(`${key}:`)[1]
        .trim()
        .split(" ")[0],
    ) / 1024;
  try {
    const deadline = performance.now() + 5000;
    while (true) {
      if (failure) throw failure;
      assert(
        child.exitCode === null &&
          child.signalCode === null &&
          performance.now() < deadline,
        `${server} failed to start`,
      );
      if (
        await fetch(`${url}/health`, { signal: AbortSignal.timeout(500) })
          .then(async (r) => {
            await r.text();
            return r.ok;
          })
          .catch(() => false)
      )
        break;
      await sleep(20);
    }
    await sleep(80);
    const idle = mem("VmRSS");
    /** @type {number[]} */
    const times = [];
    let id = 0;
    async function call() {
      const seq = ++id;
      const t = performance.now();
      const res = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          "MCP-Protocol-Version": "2025-11-25",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: seq,
          method: "tools/call",
          params: {
            name: "list_devices",
            arguments: page ? { limit: 100, offset: 5000 } : {},
          },
        }),
        signal: AbortSignal.timeout(15000),
      });
      const body = await res.text();
      times.push(performance.now() - t);
      assert(res.ok, body.slice(0, 180));
      const r = JSON.parse(
        body
          .split("\n")
          .find((x) => x.startsWith("data:"))
          ?.slice(5) ?? body,
      );
      assert.equal(r.id, seq);
      /** @type {{source:string, total:number, complete:boolean, nextOffset?:number, devices:{id:string}[]}} */
      const inventory = r.result?.structuredContent;
      assert(!r.result?.isError);
      assert.equal(inventory?.source, "rest");
      assert.equal(inventory.total, n);
      assert.equal(inventory.complete, !page);
      if (page) assert.equal(inventory.nextOffset, 5100);
      assert.deepEqual(
        inventory.devices.map((d) => d.id),
        page ? ids.slice(5000, 5100) : ids,
      );
    }
    await Promise.all(Array.from({ length: workers }, call));
    times.length = 0;
    count = 0;
    max = 0;
    const t = performance.now();
    await Promise.all(
      Array.from({ length: workers }, async () => {
        for (let i = 0; i < (burst ? 10 : 5); i++) await call();
      }),
    );
    const rate = (1000 * times.length) / (performance.now() - t);
    assert.equal(count, times.length);
    const row = {
      server,
      mode,
      round,
      idleMiB: idle,
      peakMiB: mem("VmHWM"),
      requestsPerSecond: rate,
      maxConcurrentUpstream: max,
      latencyMs: times,
    };
    console.log(JSON.stringify(row));
  } finally {
    child.kill();
    const force = setTimeout(() => child.kill("SIGKILL"), 2000);
    await closed;
    clearTimeout(force);
  }
}
const keys = [...commands.keys()];
try {
  for (let round = 0; round < 3; round++) {
    const first = round % keys.length;
    for (const mode of ["burst", "page", "full"]) {
      for (const server of keys.slice(first).concat(keys.slice(0, first)))
        await test(server, mode, round);
    }
  }
} finally {
  api.close();
  api.closeAllConnections();
}
