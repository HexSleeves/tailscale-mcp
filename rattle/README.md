# Tailscale MCP in Rattle

This experimental port implements all 25 tools, the three static resources, the device URI template and both prompts from the [TypeScript server](../README.md). It speaks MCP over stdio and stateless HTTP. The executable embeds its catalog and runs independently of Bun, Node and the checkout.

**Use local fixtures and synthetic credentials.** [Rattle is an unaudited research preview](https://github.com/anthropics/rattle). Keep the executable off production networks.

## Build

Use x86-64 Linux with AVX2, glibc 2.34 or newer, GCC, GNU ld, the development headers and libraries for libcurl 7.85+ and OpenSSL, and Bazel 9.3.1. Bazelisk reads the version in this directory. Bazel downloads build dependencies, including a Rust toolchain used by Rattle's build rules.

Use [Rattle revision `3237c1496`](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56). Follow its [bootstrap instructions](https://github.com/anthropics/rattle/blob/3237c1496bb7566637d2bacf51c67d8c984d4e56/rattle/README.md#building-from-source) in a separate checkout. Set `RATTLE_ROOT` to the **inner** `rattle` directory that contains both `MODULE.bazel` and `build/rattle`.

From this repository's root, run

```sh
export RATTLE_ROOT=/absolute/path/to/anthropics-rattle/rattle
(
  cd rattle
  bazel build --override_module="rattle=$RATTLE_ROOT" //:tailscale_mcp
  bazel test --override_module="rattle=$RATTLE_ROOT" //wire:wire_test
)
rattle/bazel-bin/tailscale_mcp --help
```

The application and JSON library use Rattle's Rust dialect. [The guards](src/guards.rt) use native Rattle contracts for risk thresholds, overflow-safe page boundaries and rate-limit counters. The default build checks the contracts and emits `tailscale_mcp.verdict.axioms`. Its verdict applies to the compiler's intermediate representation and assumes the five foreign functions in [native.c](native.c) meet their contracts. The executable, C code, linked libraries and MCP behavior have no end-to-end proof.

## Test

From the repository root with Bun and Node 22 or newer, run

```sh
bun install --frozen-lockfile
bun test rattle/catalog.test.ts
node --test --test-concurrency=1 rattle/checks/{tools,http,errors}.js
timeout 30 bun --no-env-file scripts/transport-check.ts rattle/bazel-bin/tailscale_mcp
```

The checks run the compiled server with a loopback API and a temporary CLI. They cover tool effects, access control, OAuth refresh, concurrent requests, timeouts, input and output limits, resources and prompts. The shared transport check exercises MCP `2025-11-25` and `2026-07-28` on both transports. To test a binary outside the checkout, set `RATTLE_SERVER` for the Node checks and pass its path to the shared check.

When TypeScript discovery changes, review the handler and risk checks, then refresh the embedded catalog and rebuild. The regular Bun suite compares the catalog to discovery from the TypeScript SDK client.

```sh
bun --no-env-file scripts/rattle-catalog.ts
./node_modules/.bin/biome format --write rattle/src/catalog.json
```

## Run

This example sends a discovery request without accessing a tailnet.

```sh
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}' |
  TAILSCALE_API_KEY=fixture TAILSCALE_API_BASE_URL=http://127.0.0.1:1 \
  rattle/bazel-bin/tailscale_mcp --stdio
```

Settings come from the process environment. The server never loads dotenv files.

- Set `TAILSCALE_API_KEY` or both `TAILSCALE_OAUTH_CLIENT_ID` and `TAILSCALE_OAUTH_CLIENT_SECRET`. OAuth takes precedence. Workers share a token and refresh it on the first request with 60 seconds or less remaining. An HTTP 401 invalidates the rejected token without replaying the request.
- `TAILSCALE_TAILNET` defaults to `-`. `TAILSCALE_API_BASE_URL` defaults to `https://api.tailscale.com`. Use an origin without a path. Cleartext HTTP is allowed only on loopback. API requests disable redirects and proxy use.
- `TAILSCALE_ALLOWED_TOOL_RISK` defaults to `read`. Higher levels are `write` and `admin`. Mutations run one at a time across the process, including their initial reads.
- When paging `list_devices`, keep using the same server. Rattle sorts IDs by UTF-8 bytes, so mixed-case IDs can fall on different pages from the TypeScript server's locale-based order.
- `add_tags` and `remove_tags` require a matching device identifier and an explicit current tag list. If `tags` is absent or null, the server checks `Tags`. If neither supplies a list, the merge stops before writing. An empty array is a known empty list.
- `TAILSCALE_CLI_PATH` defaults to `tailscale`. CLI tools run the executable directly. `connect_network` sends its auth key through standard input. `TAILSCALE_HTTP_TIMEOUT_MS` and `TAILSCALE_CLI_TIMEOUT_MS` each default to 30000. Each API response and the combined output from each CLI invocation are capped at 16 MiB.
- Select `--stdio` (default) or `--http` with `--host` and `--port`, or use `MCP_TRANSPORT`, `MCP_HTTP_BIND_HOST` and `MCP_HTTP_PORT`. HTTP defaults to `127.0.0.1:3000`. `--healthcheck` probes the configured port on IPv4 loopback.
- HTTP requires a separate `MCP_HTTP_BEARER_TOKEN` of at least 32 visible ASCII characters. Loopback hosts and names ending in `.ts.net` are allowed. Add hostnames with `MCP_ALLOWED_HOSTS` and exact browser origins with `MCP_ALLOWED_ORIGINS`, both comma-separated.

HTTP serves `GET /health` anonymously and accepts authenticated JSON at `POST /mcp`. It uses 16 workers and limits each peer IP to 120 MCP requests per 60 seconds. HTTP/1.1 clients requesting `Connection: keep-alive` can send up to 32 sequential requests per connection with a 100 ms idle timeout. Only authenticated MCP requests with HTTP 200 responses keep the connection open. Workers reuse upstream connections for GET requests only. It requires a content length and rejects chunked requests. The header limit is 32 KiB and the frame read deadline is 10 seconds. Both transports limit incoming requests to 1 MiB. Stdio processes requests serially. Cancellation cannot interrupt an active call.
