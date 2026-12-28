# Tailscale MCP in Blood

This standalone package implements all 25 tools, three resources, the device URI template and both prompts. The server uses Blood for MCP, HTTP, TLS, API authentication, CLI execution, validation and permissions. It embeds its catalog in `catalog.blood`.

**Experimental only.** [Blood 0.0.25](https://github.com/anomalyco/blood/releases/tag/v0.0.25) ships unaudited TLS and cryptography. Use local fixtures for testing. Avoid production credentials.

## Build and test

From this directory, with Blood 0.0.25 and Clang 16 or newer on Linux x86-64, run

```sh
blood pkg fetch
blood check
blood lint
blood test
blood --frozen build -o tailnet
./tailnet --help
```

The build uses Blood, Clang and the dependencies pinned in `package.lock`. It requires no Rust toolchain. The resulting executable can run from any directory.

## Configuration

Pass settings through the process environment. The executable does not read dotenv files or write a log file.

- Supply either `TAILSCALE_API_KEY` or both `TAILSCALE_OAUTH_CLIENT_ID` and `TAILSCALE_OAUTH_CLIENT_SECRET`. The OAuth pair takes precedence.
- `TAILSCALE_TAILNET` defaults to `-`. The default API base is `https://api.tailscale.com`. For a mock server set `TAILSCALE_API_BASE_URL` to a loopback URL. Cleartext HTTP is restricted to loopback.
- `TAILSCALE_ALLOWED_TOOL_RISK` defaults to `read`. Higher levels are `write` and `admin`. Local tools invoke `tailscale` or the executable configured in `TAILSCALE_CLI_PATH`. CLI output is limited to 16 MiB. `TAILSCALE_HTTP_TIMEOUT_MS` and `TAILSCALE_CLI_TIMEOUT_MS` each default to 30000.
- Use `--stdio` (default) or `--http`. HTTP listens only on IPv4 loopback and defaults to `127.0.0.1:3000`. For remote access, terminate TLS at a local proxy such as Tailscale Serve. Configure with `--host`, `--port`, `MCP_TRANSPORT`, `MCP_HTTP_BIND_HOST` and `MCP_HTTP_PORT`. Use `--healthcheck` for the local health endpoint.
- HTTP requires a separate `MCP_HTTP_BEARER_TOKEN` of at least 32 bytes. `MCP_ALLOWED_HOSTS` adds comma-separated hostnames. `MCP_ALLOWED_ORIGINS` allows exact browser origins. The server accepts JSON POSTs at `/mcp` and serves `GET /health` without authentication.

Read-only HTTP uses up to eight workers on one listener. Each worker handles its own connections serially and caches its own OAuth token. HTTP runs with one worker when writes are enabled to keep read-modify-write operations serialized. Stdio remains serial. Cancellation cannot interrupt an active call. The HTTP limit of 120 requests per minute is shared across workers and clients. Health checks do not consume that budget. Schema validation covers the keywords used in the embedded catalog.

## Tool behavior

- `manage_exit_nodes` approves or revokes routes advertised by a device. The legacy names `advertise` and `stop_advertising` map to `approve` and `revoke`. Omitted routes default to `0.0.0.0/0` and `::/0`. Configure advertisement on the device itself.
- `manage_file_sharing` returns an unsupported-operation error without calling the settings API. Configure Taildrop in the admin console.
- `get_network_status` returns CLI text for `format: "summary"` and structured JSON by default. `get_tailnet_info` always returns the full summary.
- `connect_network` passes explicit boolean values for DNS and route acceptance. Omit either option to use the CLI default.
