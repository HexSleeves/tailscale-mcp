# Tailscale MCP Server

<p align="center">
  <a href="https://www.npmjs.com/package/@hexsleeves/tailscale-mcp-server">
    <img src="https://img.shields.io/npm/v/@hexsleeves/tailscale-mcp-server?label=npm" alt="npm version" />
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/github/license/HexSleeves/tailscale-mcp" alt="MIT License" />
  </a>
  <a href="https://github.com/HexSleeves/tailscale-mcp/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/HexSleeves/tailscale-mcp/ci.yml?branch=main&label=CI" alt="CI status" />
  </a>
  <a href="https://hub.docker.com/r/hexsleeves/tailscale-mcp-server">
    <img src="https://img.shields.io/docker/v/hexsleeves/tailscale-mcp-server?label=Docker" alt="Docker image" />
  </a>
</p>

<p align="center">
  <a href="https://glama.ai/mcp/servers/@HexSleeves/tailscale-mcp">
    <img width="380" height="200" src="https://glama.ai/mcp/servers/@HexSleeves/tailscale-mcp/badge" alt="Tailscale MCP server on Glama" />
  </a>
</p>

A [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server for operating Tailscale from any MCP client. Supports local `stdio` for desktop clients and an authenticated HTTP transport for private tailnet deployments. Defaults to read-only access, localhost binding, and short-lived OAuth credentials where available.

---

## Native Rust server

Rust is the primary implementation. The v2 release workflow packages Linux x86-64 and macOS Apple silicon binaries as `.tar.gz` archives and Windows x86-64 as a `.zip`. When available, download the archive and `SHA256SUMS` from the [same release](https://github.com/HexSleeves/tailscale-mcp/releases), verify the checksum and extract the executable. On Windows, use `tailscale-mcp-server.exe`.

To build from source, use Rust 1.100 and Cargo from the repository root. Configure credentials before starting the server. The binary runs without Node.js or Bun.

```sh
cargo build --release --locked
./target/release/tailscale-mcp-server --stdio
```

Set the OAuth client ID and secret or `TAILSCALE_API_KEY` in the process environment or a local `.env` file. In a desktop MCP client, use the absolute executable path as the command and pass credentials through the client's environment. For HTTP set `MCP_HTTP_BEARER_TOKEN` to a separate token of at least 32 characters and run the binary with `--http --host 127.0.0.1 --port 3000`. Browser requests require an exact origin in `MCP_ALLOWED_ORIGINS`.

The Rust server reads its own settings from the process environment first, then from the local `.env`. Set `DOTENV_CONFIG_PATH` to require a specific file. In that mode, quote values containing spaces and fix malformed entries before startup. File values are literal, with no variable substitution. Set proxy and CLI environment variables in the parent process because the server keeps file settings private.

Build the local image with `docker build -t tailscale-mcp:rust-local .`. It runs as a non-root user and uses stdio by default. The image has no Tailscale CLI. For host network status, local peers, ping and local network changes, run the native binary on a machine with the CLI installed. If the CLI fails, Rust reports a status error instead of returning tailnet settings as network status.

## Table of Contents

- [Features](#features)
- [Requirements](#requirements)
- [Quick Start](#quick-start)
  - [Claude Desktop](#claude-desktop)
  - [Claude Code (CLI)](#claude-code-cli)
  - [Cursor](#cursor)
- [Tool Reference](#tool-reference)
- [Resources and Prompts](#resources-and-prompts)
- [Configuration](#configuration)
- [HTTP Transport](#http-transport)
- [Docker](#docker)
- [Example Prompts](#example-prompts)
- [Development](#development)
- [Contributing](#contributing)

---

## Features

- **Device management** — list, authorize, deauthorize, delete, expire keys, manage routes.
- **Network operations** — connect/disconnect host, ping peers, get CLI status and version.
- **Administration** — tailnet info, file sharing, exit nodes, webhooks, device tags, server version.
- **ACL and policy** — read/validate/update ACL, DNS settings, auth keys, policy files.
- **Read-only resources** — tailnet summary, device list, per-device detail, current ACL.
- **Prompts** — guided connectivity diagnosis and ACL change review.
- **Risk-gated tools** — `read`, `write`, and `admin` levels via `TAILSCALE_ALLOWED_TOOL_RISK`.
- **OAuth + API key** — OAuth client credentials (preferred) or legacy API key.
- **Private HTTP mode** — bearer auth, Host validation, request size limits, health check endpoint.
- **Docker support** — pre-built images on Docker Hub and GHCR; sidecar deployment with Tailscale Serve.

---

## Requirements

Choose a runtime.

- **Rust binary** for native use, including CLI tools.
- **Docker** for API tools. Build locally to use the Rust image before its first release.
- **Node.js 20+** for the TypeScript compatibility package. Existing `npx -y @hexsleeves/tailscale-mcp-server` configurations continue to use TypeScript.

Plus one auth method:

- OAuth client credentials: `TAILSCALE_OAUTH_CLIENT_ID` + `TAILSCALE_OAUTH_CLIENT_SECRET` (preferred).
- Legacy API key: `TAILSCALE_API_KEY`.

For `manage_exit_nodes`, both `advertise` and `stop_advertising` require a `deviceId` and an explicit, nonempty `routes` array. Older clients that relied on implicit IPv4 and IPv6 defaults should send `"routes": ["0.0.0.0/0", "::/0"]` only when both default routes are intended.

The local **Tailscale CLI** is optional. It is only required for CLI-backed tools: `list_local_peers`, `get_network_status`, `connect_network`, `disconnect_network`, `ping_peer`, `get_version`, and `manage_exit_nodes` (set/clear operations).

---

## Quick Start

Replace `/absolute/path/to/tailscale-mcp-server` with the full path to your release binary. When moving from npm, remove the old `npx` arguments and keep your credential and risk settings.

### Claude Desktop

Edit `~/.claude/claude_desktop_config.json` (create if absent).

#### OAuth credentials (recommended)

```json
{
  "mcpServers": {
    "tailscale": {
      "command": "/absolute/path/to/tailscale-mcp-server",
      "args": ["--stdio"],
      "env": {
        "TAILSCALE_OAUTH_CLIENT_ID": "your-client-id",
        "TAILSCALE_OAUTH_CLIENT_SECRET": "your-client-secret",
        "TAILSCALE_TAILNET": "-"
      }
    }
  }
}
```

#### API key

```json
{
  "mcpServers": {
    "tailscale": {
      "command": "/absolute/path/to/tailscale-mcp-server",
      "args": ["--stdio"],
      "env": {
        "TAILSCALE_API_KEY": "tskey-api-...",
        "TAILSCALE_TAILNET": "-"
      }
    }
  }
}
```

#### Enable write/admin tools

Add `TAILSCALE_ALLOWED_TOOL_RISK` to the `env` block:

```json
"TAILSCALE_ALLOWED_TOOL_RISK": "write"
```

Use `"write"` to authorize a device or expire its device key. Use `"admin"` to create or delete auth keys, deauthorize or delete a device, or connect or disconnect the host.

#### Local Docker image

```json
{
  "mcpServers": {
    "tailscale": {
      "command": "docker",
      "args": [
        "run", "--rm", "-i",
        "-e", "TAILSCALE_API_KEY=tskey-api-...",
        "-e", "TAILSCALE_TAILNET=your-tailnet",
        "tailscale-mcp:rust-local"
      ]
    }
  }
}
```

---

### Claude Code (CLI)

```bash
claude mcp add tailscale \
  -e TAILSCALE_API_KEY=tskey-api-... \
  -e TAILSCALE_TAILNET=- \
  -- /absolute/path/to/tailscale-mcp-server --stdio
```

With write access:

```bash
claude mcp add tailscale \
  -e TAILSCALE_API_KEY=tskey-api-... \
  -e TAILSCALE_TAILNET=- \
  -e TAILSCALE_ALLOWED_TOOL_RISK=write \
  -- /absolute/path/to/tailscale-mcp-server --stdio
```

---

### Cursor

Add to `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global):

```json
{
  "mcpServers": {
    "tailscale": {
      "command": "/absolute/path/to/tailscale-mcp-server",
      "args": ["--stdio"],
      "env": {
        "TAILSCALE_API_KEY": "tskey-api-...",
        "TAILSCALE_TAILNET": "-"
      }
    }
  }
}
```

---

## Tool Reference

### Devices

| Tool | Description | Min risk |
|------|-------------|----------|
| `tailnet_health` | Count online, offline, unknown and unauthorized devices | `read` |
| `diagnose_device` | Check a device ID and compare advertised and enabled routes | `read` |
| `list_local_peers` | Inspect the local CLI peer view separately | `read` |
| `device_key_expiry` | List expired and upcoming device keys | `read` |
| `configuration_history` | Show configuration changes within an inclusive time window | `read` |
| `validate_policy` | Submit HuJSON for validation without saving it | `read` |
| `preview_device_tags` | Compare proposed and current device tags locally | `read` |
| `list_devices` | List all devices in the configured tailnet | `read` |
| `device_action` | Authorize or expire a device key (`write`); deauthorize or delete (`admin`) | `write` / `admin` |
| `manage_routes` | Enable or disable advertised routes for a device | `write` |

### Network

| Tool | Description | Min risk |
|------|-------------|----------|
| `get_network_status` | Get current Tailscale network status via local CLI | `read` |
| `connect_network` | Connect this host to Tailscale with optional CLI flags | `admin` |
| `disconnect_network` | Disconnect this host from Tailscale | `admin` |
| `ping_peer` | Ping a Tailscale peer through the local CLI | `read` |
| `get_version` | Get local Tailscale CLI version information | `read` |

### Administration

| Tool | Description | Min risk |
|------|-------------|----------|
| `get_tailnet_info` | Get detailed information about the configured tailnet | `read` |
| `get_taildrop_status` | Inspect local destination eligibility and the last successful Taildrop change in a selected audit window | `read` |
| `manage_file_sharing` | Read local Taildrop capability and any available policy with `get_status` | `read` |
| `manage_exit_nodes` | List exit nodes (`read`); set, clear, advertise, or stop advertising (`admin`) | `read` / `admin` |
| `manage_webhooks` | List webhooks (`read`); create, delete, or test webhooks (`write`) | `read` / `write` |
| `manage_device_tags` | Read (`read`) or update (`write`) tags for a device | `read` / `write` |
| `get_version_info` | Return server version identifier | `read` |

### ACL and Policy

| Tool | Description | Min risk |
|------|-------------|----------|
| `manage_acl` | Read (`read`), validate, or update (`write`) the tailnet ACL policy | `read` / `write` |
| `manage_dns` | Read (`read`) or update (`write`) Tailscale DNS settings | `read` / `write` |
| `manage_keys` | List auth keys (`read`); create or delete (`admin`) | `read` / `admin` |
| `manage_policy_file` | Read (`read`) or update (`write`) the tailnet policy file | `read` / `write` |

---

## Resources and Prompts

### Resources (read-only)

| URI | Description |
|-----|-------------|
| `tailscale://tailnet/summary` | High-level tailnet summary |
| `tailscale://devices` | All devices in the tailnet |
| `tailscale://devices/{deviceId}` | Detail for a single device |
| `tailscale://acl/current` | Current ACL policy |

### Prompts

| Name | Description |
|------|-------------|
| `diagnose_tailnet_connectivity` | Guided diagnostic for connectivity issues |
| `review_acl_change` | Structured review workflow for ACL policy changes |

---

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `TAILSCALE_OAUTH_CLIENT_ID` | — | OAuth client ID (preferred auth method) |
| `TAILSCALE_OAUTH_CLIENT_SECRET` | — | OAuth client secret (required with `CLIENT_ID`) |
| `TAILSCALE_API_KEY` | — | Legacy API key fallback |
| `TAILSCALE_TAILNET` | `-` | Stable tailnet ID, tailnet name or `-` for the default tailnet |
| `TAILSCALE_ORGANIZATION_NAME` | unset | Optional operator-supplied organization label |
| `TAILSCALE_LEGACY_ID` | unset | Optional Legacy ID from the General page, if your tailnet has one |
| `TAILSCALE_API_BASE_URL` | `https://api.tailscale.com` | Tailscale API base URL (https required except for localhost) |
| `TAILSCALE_ALLOWED_TOOL_RISK` | `read` | Maximum allowed tool risk: `read`, `write`, or `admin` |
| `TAILSCALE_HTTP_TIMEOUT_MS` | `30000` | Milliseconds per API or OAuth request, including the response body. Token and API requests have separate deadlines. |
| `TAILSCALE_CLI_TIMEOUT_MS` | `30000` | Milliseconds per CLI command. Commands also stop after 16 MiB of combined stdout and stderr. |
| `TAILSCALE_CLI_PATH` | `tailscale` | Path to the local Tailscale CLI binary |
| `MCP_TRANSPORT` | `stdio` | Transport mode: `stdio` or `http` |
| `MCP_HTTP_BIND_HOST` | `127.0.0.1` | Host to bind in HTTP mode |
| `MCP_HTTP_PORT` | `3000` | Port to bind in HTTP mode |
| `MCP_HTTP_BEARER_TOKEN` | — | Required for HTTP mode (minimum 32 characters) |
| `MCP_ALLOWED_HOSTS` | — | Comma-separated additional allowed HTTP Host header values |
| `MCP_ALLOWED_ORIGINS` | — | Exact comma-separated browser origins, e.g. `https://mcp.example.ts.net`. Unset rejects all Origin headers. Native clients may omit Origin. |
| `LOG_LEVEL` | `info` | Log verbosity: `debug`, `info`, `warn`, or `error` |
| `MCP_SERVER_LOG_FILE` | — | Optional file path for log output |

### Risk levels

- `read` — list devices, inspect status, read resources, run diagnostics.
- `write` allows device authorization and device-key expiry, plus updates to ACLs, DNS, routes, policy files, webhooks and tags.
- `admin` also allows device deletion and deauthorization, connecting or disconnecting the host, creating or deleting auth keys and controlling exit nodes.

---

## Read-only investigations

Both stdio and HTTP support 2025 initialization and 2026-07-28 per-request negotiation. The latter accepts direct calls or `server/discover`. Use a private, single-operator endpoint. The HTTP bearer authenticates access to the server's shared upstream identity.

- Call `list_devices` with `{"query":"web","os":"linux","tag":"tag:prod","online":false,"offset":0,"limit":50}`. Filters combine. Search covers IDs, device names, hostnames, addresses and tags. Optional paging sorts by ID and accepts limits of 1–500. Follow `nextOffset` until null. Each page fetches fresh REST inventory, so changes between calls can shift results. Omit paging to retain the full array. `total` counts matches and `complete` means the response contains all matches.
- Inventory requires `devices:core:read`. REST failures surface as errors. An empty REST list remains empty. `list_local_peers` requires local CLI access and always reports `source: "cli"` and `complete: false`. Summary tools and resources mark unavailable settings in `unavailable` when `feature_settings:read` is missing or the settings request fails.
- `get_tailnet_info` and `tailscale://tailnet/summary` keep `source: "rest"` for device inventory. The `sources` map reports `rest`, `cli`, `configured` or `unavailable` for each field. An unavailable value is omitted. A verified disabled setting is `false`. The original `complete` and `unavailable` fields still cover name, organization, DNS, MagicDNS, file sharing and Tailnet Lock.
- The local CLI can supply the tailnet name, stable `id`, Tailnet Lock and Taildrop capability. The running profile must match the configured stable ID or a non-external REST device by node ID. The server checks the profile again after reading lock status. MagicDNS uses DNS configuration, DNS preferences, legacy settings, then the matched CLI. Containers without a CLI retain REST data.
- With optional `tailnets:read`, the server looks up the matching stable ID in the [organization tailnet list](https://tailscale.com/docs/features/tailnet-creation-api) for a display name and `organizationId`. It checks up to 10 pages. Set `TAILSCALE_TAILNET` to a stable ID such as `T123456CNTRL` for this lookup without a local profile. The organization ID never substitutes for an organization name.
- `manage_file_sharing` with `get_status` separates the local node’s advertised `fileSharingAvailable` capability from `fileSharingPolicyEnabled` (also returned as `fileSharing` when known). A capability alone cannot establish tailnet policy or guarantee transfers. The public settings API lacks a supported Taildrop toggle. Legacy `enable` and `disable` requests fail without a write. Use the Tailscale admin console to change policy.
- Use `tailnet_health` for reported status counts. Unknown status is counted separately. `diagnose_device` takes `{"deviceId":"node-id"}` and also requires `devices:routes:read`. Pending routes may be intentional. Neither tool probes connectivity. `device_key_expiry` accepts `{"days":30}` (default 30, range 0–365), includes already expired device keys and counts disabled or unknown expirations separately.
- `preview_device_tags` accepts `{"deviceId":"node-id","tags":["tag:web"]}`. It shows additions and removals without checking tag ownership. `validate_policy` accepts `{"policy":"{\"acls\":[] }"}` and sends the proposal to the validation endpoint. Grant `policy_file:read` with `devices:core:read` and `devices:posture_attributes:read`. Existing `manage_acl` validation retains its write gate.
- `configuration_history` requires `logs:configuration:read`. Try `{"start":"2026-01-01T00:00:00Z","end":"2026-01-01T01:00:00Z","limit":50}` with a recent interval. The server permits up to 24 hours and returns the last 1–500 events (default 50) with actor and target metadata. It omits raw before/after values. Treat device names and identities as sensitive.

### Identity and Taildrop diagnostics

The summary tool and resource expose `identity` with `tailnetId`, `displayName`, `organizationId`, `organizationName`, `legacyId` and `dnsSuffix`. Unknown identity values are `null`. Configured labels are marked `configured` in `sources` and never establish membership. The [Legacy ID](https://tailscale.com/docs/concepts/tailnet-name) may contain a personal email. Only configure values you want to share with clients. See `unavailableReasons` for missing permissions, unavailable profiles, unsupported fields and temporary request failures.

Call `get_taildrop_status` with `{}` to read the last 24 hours of [configuration audit logs](https://tailscale.com/docs/features/logging/audit-logging) and inspect the verified CLI peer list. The tool sends no files. It needs `logs:configuration:read` for audit evidence and `devices:core:read` for local matching. These reads fail independently.

- `administrativePolicy.enabled` is the last successful enable or disable event in that window. Check `lastChanged`, `start`, `end` and `source`. An empty window gives `null` and `noEvents`. Confirm the current **Send Files** toggle on the [General page](https://login.tailscale.com/admin/settings/general). History never overrides live capability or the summary policy.
- Use `{"lookbackDays":7,"daysAgo":7}` for the preceding week. Windows span 1–7 days, end 0–89 days ago, and must fit within 90 days. Smaller windows reduce the risk of upstream timeouts.
- `destinations.devices` includes the peer ID, name and status reported by the CLI. Counts cover the entire peer list. Pass `offset` and `limit` (default 100, maximum 500) to page through it. `canSendNow` combines the local capability with eligible peers and may be `null` if evidence is missing. A positive result does not guarantee delivery. Hosted deployments without a verified CLI return `null` for local diagnostics.

Mutations require explicit payloads. Only `clear` clears the local exit node. Advertising or withdrawing routes requires both `deviceId` and a nonempty `routes` array. Explicit false and empty replacement lists are preserved.

See [Tailscale credential scopes](https://tailscale.com/docs/reference/trust-credentials) and [configuration audit logging](https://tailscale.com/docs/features/logging/audit-logging).

## HTTP Transport

HTTP mode is intended for private tailnet access. It requires `MCP_HTTP_BEARER_TOKEN` and binds to `127.0.0.1` by default.

```bash
export MCP_TRANSPORT=http
export MCP_HTTP_BEARER_TOKEN="$(openssl rand -base64 32)"
export TAILSCALE_OAUTH_CLIENT_ID="your-client-id"
export TAILSCALE_OAUTH_CLIENT_SECRET="your-client-secret"
export TAILSCALE_TAILNET="-"

./target/release/tailscale-mcp-server --http --host 127.0.0.1 --port 3000
```

Expose privately with Tailscale Serve (recommended for tailnet deployments):

```bash
tailscale serve --bg 443 localhost:3000
```

Do not use Tailscale Funnel for normal MCP operation. Funnel makes the endpoint publicly reachable on the internet.

A `GET /health` endpoint returns `200 OK` when the server is running.

For full Docker sidecar deployment instructions, see [docs/docker.md](docs/docker.md).

---

## Docker

Build the image locally and pass an exported API key through Docker for stdio.

```bash
docker build -t tailscale-mcp:rust-local .
docker run --rm -i -e TAILSCALE_API_KEY tailscale-mcp:rust-local
```

For authenticated HTTP, set the API credentials and a separate `MCP_HTTP_BEARER_TOKEN`, then run `docker compose up --build -d`. The default endpoint is `http://127.0.0.1:3000/mcp`. If upgrading a direct Docker invocation that relied on automatic HTTP startup, explicitly select `--http`. See [Docker setup](docs/docker.md) for port mapping and private Tailscale Serve.

---

## Example Prompts

Once the server is connected to your MCP client, try these:

- "List my Tailscale devices and show which ones are offline."
- "What is the current Tailscale network status on this machine?"
- "Diagnose connectivity to my NAS at 100.64.0.5."
- "Show me the current ACL policy for my tailnet."
- "Review this ACL change before I apply it." *(attach the new policy)*
- "What DNS nameservers is my tailnet using?"
- "List all active webhooks in my tailnet."

---

## Development

The [experimental Rattle port](rattle/README.md) builds a standalone Linux x86-64 server with the original 25 tools, resources, prompts and two MCP transports. Rust and npm also include `get_taildrop_status` for a total of 26 tools. Its guide covers the compiler, native dependencies, verification limits and loopback tests.

```bash
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked
bun scripts/transport-check.ts
```

The shared transport check uses Bun to exercise the Rust binary against a local fixture. For the npm compatibility package, run `bun install --frozen-lockfile`, `bun run qa:full` and `bun run build`.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full development workflow, commit conventions, and release process.

### Benchmark device reads

On Linux with Node 22 or newer, pass one or more existing builds. The Node option takes a JavaScript entry point. The other options take compiled executables.

```bash
node scripts/benchmark.mjs --node dist/index.js --bun dist/server \
  --rust /path/to/tailscale-mcp-server --blood /path/to/tailnet \
  --rattle rattle/bazel-bin/tailscale_mcp
```

The script starts each server with synthetic credentials and a loopback API. It runs three rounds in rotating order and prints one JSON line per server and workload. It checks device IDs, totals, pagination and upstream request counts.

- `burst` measures 80 calls across eight clients with 25 devices and a 10 ms upstream delay. This short burst stays below the rate limit.
- `page` and `full` each measure five sequential calls against 10,000 devices without added delay. The page requests 100 devices at offset 5,000.

Each workload uses a fresh process. Latency ends when the client receives the response body. Throughput includes client validation. Idle and peak resident memory come from Linux `/proc` and cover the server process only.

---

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

- [CONTRIBUTING.md](CONTRIBUTING.md) — development setup, commit conventions, PR process.
- [SECURITY.md](SECURITY.md) — responsible disclosure policy.
- [LICENSE](LICENSE) — MIT.
