import { timingSafeEqual } from "node:crypto";
import { isIPv6 } from "node:net";
import type { NextFunction, Request, Response } from "express";
import type { AppConfig } from "../config/env.js";

export function validateBearerToken(
  authorization: string | undefined,
  expectedToken: string,
): boolean {
  if (!authorization?.startsWith("Bearer ")) {
    return false;
  }

  const received = authorization.slice("Bearer ".length);
  const receivedBuffer = Buffer.from(received);
  const expectedBuffer = Buffer.from(expectedToken);

  return (
    receivedBuffer.length === expectedBuffer.length &&
    timingSafeEqual(receivedBuffer, expectedBuffer)
  );
}

function hostnameOf(hostHeader: string): string | undefined {
  if (!hostHeader.startsWith("[")) {
    return hostHeader.split(":")[0]?.toLowerCase();
  }

  const address = /^\[([^\]%]+)\](?::\d*)?$/.exec(hostHeader)?.[1];
  return address && isIPv6(address) ? address.toLowerCase() : undefined;
}

function normalizeAllowedHost(allowed: string): string {
  const address = /^\[(.*)\]$/.exec(allowed)?.[1];
  return (address && isIPv6(address) ? address : allowed).toLowerCase();
}

export function isAllowedHost(
  hostHeader: string | undefined,
  extraHosts: string[] = [],
): boolean {
  if (!hostHeader) {
    return false;
  }

  const host = hostnameOf(hostHeader);
  if (!host) {
    return false;
  }

  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host.endsWith(".ts.net") ||
    extraHosts.map(normalizeAllowedHost).includes(host)
  );
}

export function createHttpAuthMiddleware(config: AppConfig) {
  const origins = new Set(
    config.MCP_ALLOWED_ORIGINS?.split(",")
      .map((value) => value.trim())
      .filter(
        (value) =>
          URL.canParse(value) &&
          new URL(value).origin === value &&
          /^https?:/.test(value),
      ),
  );
  const extraHosts = config.MCP_ALLOWED_HOSTS?.split(",")
    .map((host) => host.trim())
    .filter(Boolean);

  return (req: Request, res: Response, next: NextFunction) => {
    if (!isAllowedHost(req.headers.host, extraHosts)) {
      res.status(403).json({ error: "Forbidden host" });
      return;
    }

    if (req.headers.origin !== undefined && !origins.has(req.headers.origin)) {
      res.status(403).json({ error: "Forbidden origin" });
      return;
    }
    if (req.headers.origin !== undefined) {
      res.vary("Origin");
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
    }
    // Browsers send preflights without credentials.
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "POST");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, Last-Event-ID",
      );
      res.setHeader("Access-Control-Max-Age", "600");
      res.status(204).end();
      return;
    }
    if (
      !config.MCP_HTTP_BEARER_TOKEN ||
      !validateBearerToken(
        req.headers.authorization,
        config.MCP_HTTP_BEARER_TOKEN,
      )
    ) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    next();
  };
}
