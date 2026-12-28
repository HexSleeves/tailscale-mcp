FROM rust:1.100-bookworm AS builder
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY rust ./rust
RUN cargo build --release --locked -j 4

FROM gcr.io/distroless/cc-debian12:nonroot AS runtime
COPY --from=builder /app/target/release/tailscale-mcp-server /usr/local/bin/
ENTRYPOINT ["/usr/local/bin/tailscale-mcp-server"]
EXPOSE 3000

FROM runtime AS http
CMD ["--http", "--host", "0.0.0.0", "--port", "3000"]
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD ["/usr/local/bin/tailscale-mcp-server", "--healthcheck", "--host", "127.0.0.1", "--port", "3000"]

FROM runtime AS stdio
