FROM rust:1.100-bookworm AS builder
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY rust ./rust
RUN cargo build --release --locked -j 4

FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=builder /app/target/release/tailscale-mcp-server /usr/local/bin/
ENTRYPOINT ["/usr/local/bin/tailscale-mcp-server"]
EXPOSE 3000
