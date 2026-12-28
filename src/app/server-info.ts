import packageJson from "../../package.json" with { type: "json" };

declare const __SERVER_VERSION__: string;

export const serverInfo = {
  name: "tailscale-mcp-server",
  version:
    typeof __SERVER_VERSION__ === "string"
      ? __SERVER_VERSION__
      : packageJson.version,
};
