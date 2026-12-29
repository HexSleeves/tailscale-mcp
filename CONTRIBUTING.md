# Contributing to Tailscale MCP Server

Thank you for taking the time to contribute. This document covers how to set up a development environment, run tests, follow commit conventions, and get changes merged.

## Table of Contents

- [Development Setup](#development-setup)
- [Running the Server Locally](#running-the-server-locally)
- [Tests](#tests)
- [Lint and Format](#lint-and-format)
- [Commit Conventions](#commit-conventions)
- [Pull Request Process](#pull-request-process)
- [Release Process](#release-process)
- [Security Issues](#security-issues)

---

## Development Setup

Install Rust through rustup. The repository pins the toolchain. Bun runs the shared transport check and builds the TypeScript compatibility package.

```bash
# 1. Fork and clone
git clone https://github.com/HexSleeves/tailscale-mcp.git
cd tailscale-mcp

# 2. Build the native server
cargo build --locked

# 3. Copy the example env file and fill in your credentials
cp .env.example .env
# edit .env — set TAILSCALE_API_KEY or TAILSCALE_OAUTH_CLIENT_ID/SECRET
```

---

## Running the Server Locally

```bash
# Start with stdio transport (default)
cargo run --locked -- --stdio

# Start with HTTP transport
MCP_TRANSPORT=http \
MCP_HTTP_BEARER_TOKEN="$(openssl rand -base64 32)" \
cargo run --locked -- --http --port 3000
```

Connect a client with the MCP Inspector:

```bash
bunx @modelcontextprotocol/inspector ./target/debug/tailscale-mcp-server
```

---

## Tests

### Rust server

The Rust binary uses rmcp for stdio and Streamable HTTP. The JSON catalogs in `rust/` capture the TypeScript server's discovery responses. The Rust binary embeds them at compile time and validates tool arguments and results against their schemas. Keep the catalog, risk checks in `rust/tools.rs`, dispatch and tests in sync when adding operations. Test untrusted arguments through the binary, including missing fields and denied writes.

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked
bun scripts/transport-check.ts
```

The integration suite uses a loopback OAuth and REST fixture and a CLI double. The last command runs the same 2025 and 2026 protocol checks as the TypeScript binary. Bun is only needed for this shared test. It uses the debug executable under `target/debug` (including the `.exe` suffix on Windows) and runs each server in a temporary directory without loading the checkout’s `.env`.

### npm compatibility

Run `bun install --frozen-lockfile` first.

```bash
# Run all tests once
bun test

# Run tests in watch mode
bun test --watch

# Run a single test file
bun test src/__test__/config.test.ts
```

Full verification (typecheck + lint + tests + build):

```bash
bun run qa:full
```

All tests must pass and `bun run typecheck` must succeed before a PR is merged.

---

## Lint and Format

Use `cargo fmt` and Clippy for Rust. The npm package uses [Biome](https://biomejs.dev) for both linting and formatting.

```bash
# Check lint and format (no writes)
bun run check

# Apply safe auto-fixes
bun run check:fix

# Format only
bun run format

# Lint only
bun run lint
```

CI enforces `bun run check` with no uncommitted changes allowed after the run.

---

## Commit Conventions

This project follows [Conventional Commits](https://www.conventionalcommits.org/).

```
<type>(<scope>): <subject>

[optional body]

[optional footer]
```

Common types:

| Type | When to use |
|------|-------------|
| `feat` | New feature or capability |
| `fix` | Bug fix |
| `chore` | Build, deps, CI, or config change |
| `docs` | Documentation only |
| `test` | Adding or improving tests |
| `refactor` | Code change that neither fixes a bug nor adds a feature |
| `security` | Security improvement (use `fix` if it resolves a CVE) |

Scope examples: `mcp`, `security`, `ci`, `tools`, `config`.

Keep the subject line under 72 characters. Use the imperative mood ("add", "fix", "remove", not "added", "fixed", "removed").

---

## Pull Request Process

1. Create a feature branch from `main`:
   ```bash
   git checkout -b feat/short-description
   ```
2. Make your changes and add tests for new behaviour.
3. Run the Rust checks above and `bun run qa:full` for npm compatibility.
4. Push and open a pull request against `main`.
5. Fill in the PR template (what, why, how to test).
6. At least one approval is required before merging.
7. Squash-merge is preferred for feature branches; merge commits are used for release PRs.

Please keep PRs focused. Unrelated cleanup belongs in a separate PR.

---

## Optional live tailnet check

Run this separately from the offline tests. Export `TAILSCALE_TAILNET` for the intended network and supply `TAILSCALE_OAUTH_CLIENT_ID` and `TAILSCALE_OAUTH_CLIENT_SECRET` or `TAILSCALE_API_KEY` through your secret manager. Use a credential with read access to devices, DNS and settings. The test contacts the production Tailscale API and never requests a configuration change.

```sh
cargo build --locked
TAILSCALE_LIVE_TEST=1 bun --no-env-file scripts/live-check.ts
bun run build
TAILSCALE_LIVE_TEST=1 bun --no-env-file scripts/live-check.ts --npm
```

The check starts the local server over stdio at read risk. It compares device IDs and health totals, then verifies MagicDNS against DNS preferences in both the summary tool and resource. It also checks field sources and compares Taildrop status against both summaries. Add `--rest-only` to simulate a container without the CLI or `--require-local` to require a verified local profile, Tailnet Lock and Taildrop capability. Add `--require-organization` to require the optional organization ID with `tailnets:read`. Add `--require-audit` to verify that the Taildrop audit query succeeds, including windows with no events. A device joining or leaving between reads can invalidate the comparison. Output includes counts and unavailable field names. The script suppresses server stderr and raw responses.

## Release Process

Releases are automated via GitHub Actions. No manual npm or Docker publish steps are needed.

1. Ensure `main` is in a releasable state (all CI checks green).
2. Bump the version in `Cargo.toml`, `package.json` and `server.json`, refresh `Cargo.lock` with `cargo check`, following semantic versioning.
3. Update `CHANGELOG.md`: move items from `[Unreleased]` to a new dated version section.
4. Commit the version bump:
   ```bash
   git commit -m "chore: bump version to X.Y.Z"
   ```
5. Tag the commit:
   ```bash
   git tag vX.Y.Z
   git push origin main --tags
   ```

Pushing a `v*` tag triggers the release workflow which:

- Publishes the package to npm (`@hexsleeves/tailscale-mcp-server`).
- Builds and pushes Docker images to Docker Hub (`hexsleeves/tailscale-mcp-server`) and GHCR (`ghcr.io/hexsleeves/tailscale-mcp-server`).
- Attaches the Linux x86-64, macOS arm64 and Windows x86-64 Rust archives and SHA256SUMS to the GitHub release.

To retry a release, dispatch the workflow on the existing version tag with
`gh workflow run release.yml --ref vX.Y.Z`. Branch dispatches fail before checkout.
All builds use the event commit. The npm step skips versions already on the registry.

---

## Security Issues

Please do not open a public GitHub issue for security vulnerabilities. Follow the disclosure process in [SECURITY.md](SECURITY.md).

## MCP operation changes

Update discovery schemas, risk checks, public client tests and README examples together. For mutations, test missing inputs and denied calls with a fake upstream and assert zero writes. After building the binary, run `bun scripts/transport-check.ts` to exercise both wire versions on stdio and authenticated loopback HTTP.
