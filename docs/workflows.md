# Build and release workflows

[CI](../.github/workflows/ci.yml) checks the Rust server and npm compatibility package in separate jobs. Rust uses the pinned toolchain, verifies the package version, runs formatting, Clippy and tests, then exercises the compiled server on stdio and authenticated HTTP. The npm job builds and tests TypeScript, checks its Bun binary and audits dependencies. See [local checks](../CONTRIBUTING.md#tests).

[Docker CI](../.github/workflows/docker.yml) builds the root Dockerfile for Linux amd64 and arm64. Pull requests only build. Main pushes and manual runs can publish branch and commit tags to GHCR under the repository name.

[Release](../.github/workflows/release.yml) runs on version tags or manual dispatch with a release tag. The tag must match the Rust and npm versions. The shared [native workflow](../.github/workflows/native.yml) runs Rust tests and checks the optimized executable’s MCP version response on each platform. Linux validation also checks both transports. The npm package remains TypeScript.

After validation, publication jobs handle npm and the multi-architecture Rust images. Release images use `ghcr.io/hexsleeves/tailscale-mcp-server` and, when Docker Hub credentials are configured, `hexsleeves/tailscale-mcp-server`. The GitHub release attaches `tailscale-mcp-server-linux-x86_64.tar.gz`, `tailscale-mcp-server-macos-arm64.tar.gz`, `tailscale-mcp-server-windows-x86_64.zip` and `SHA256SUMS`. Run `sha256sum --ignore-missing -c SHA256SUMS` alongside the downloaded archive before extracting it. For other native targets, build from source.
