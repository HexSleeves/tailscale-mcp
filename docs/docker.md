# Running the Rust server in Docker

Build from the repository root. The image runs as a non-root user and contains the server and its runtime libraries. It has no shell, Node.js, Bun or Tailscale CLI. Use the native executable for operations that need the host CLI. Sharing a network namespace with a sidecar does not install its CLI in the app container.

## Desktop clients

Build once with `docker build -t tailscale-mcp:rust-local .`. With an API key exported in the client environment, run the following command through the MCP client.

```sh
docker run --rm -i -e TAILSCALE_API_KEY -e TAILSCALE_TAILNET tailscale-mcp:rust-local
```

For OAuth, replace `-e TAILSCALE_API_KEY` with `-e TAILSCALE_OAUTH_CLIENT_ID -e TAILSCALE_OAUTH_CLIENT_SECRET`. Keep stdin open with `-i` and leave terminal allocation disabled. The image starts in stdio mode and exits when stdin closes.

## Private HTTP on the Docker host

Set credentials in the environment or a local `.env`. Set a separate `MCP_HTTP_BEARER_TOKEN` of at least 32 characters and configure the client with the same token. Keep the default read-only risk level unless the client needs mutations.

```sh
docker compose up --build -d --wait
docker compose ps
curl -fsS "http://$(docker compose port tailscale-mcp 3000)/health"
```

Compose publishes only on host loopback. The container listens on port 3000 on its bridge interface. The curl command reads the published address from Compose, including any port set in the Compose env file. Send MCP requests to `/mcp` with an Authorization bearer header. Browser clients also need an exact origin in `MCP_ALLOWED_ORIGINS`. The built-in health probe checks the local HTTP listener without calling Tailscale.

For a detached container, build the `http` target. Put either `TAILSCALE_API_KEY` or both `TAILSCALE_OAUTH_CLIENT_ID` and `TAILSCALE_OAUTH_CLIENT_SECRET` in a dedicated `.env` file along with `MCP_HTTP_BEARER_TOKEN`. Use plain `NAME=value` lines without shell quotes. Docker passes every entry to the container.

```sh
docker build --target http -t tailscale-mcp:http-local .
docker run -d --name tailscale-mcp --env-file .env -p 127.0.0.1:3000:3000 tailscale-mcp:http-local
docker inspect --format '{{.State.Health.Status}}' tailscale-mcp
```

The HTTP target starts with `--http --host 0.0.0.0 --port 3000` and includes an executable health check. Change only the host side of the port mapping when using another local port. The default stdio image has no automatic probe. If you run it with explicit HTTP arguments, configure your orchestrator to execute `/usr/local/bin/tailscale-mcp-server --healthcheck` with the same host and port as the server.

Use `docker compose logs tailscale-mcp` to diagnose startup errors and `docker compose down` to stop the local service.

## Tailscale Serve

Follow the [sidecar guide](../deploy/README.md) for private HTTPS. That Compose project builds the same Rust image and binds the app to loopback inside the sidecar network namespace. It requires a separate Tailscale node auth key. No host port is published.
