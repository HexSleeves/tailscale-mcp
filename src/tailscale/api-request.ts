import type { AppConfig } from "../config/env.js";
import type { AppLogger } from "../observability/logger.js";
import { redact } from "../observability/redaction.js";
import { withHttpTimeout } from "./http-timeout.js";
import { OAuthTokenProvider } from "./oauth-token-provider.js";

export interface ApiResult<T> {
  success: boolean;
  data?: T;
  error?: string;
  statusCode?: number;
}

interface RequestOptions {
  method?: string;
  json?: unknown;
  body?: BodyInit;
  accept?: string;
  contentType?: string;
  maxBytes?: number;
}

function requestInit(token: string, options: RequestOptions): RequestInit {
  const headers = new Headers({
    Authorization: `Bearer ${token}`,
    Accept: options.accept ?? "application/json",
  });
  let body = options.body;
  if (options.json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(options.json);
  } else if (options.contentType) {
    headers.set("Content-Type", options.contentType);
  }
  return { method: options.method ?? "GET", headers, body };
}

async function readBody(
  response: Response,
  maxBytes?: number,
): Promise<unknown> {
  const contentType = response.headers.get("content-type") ?? "";
  const text = maxBytes
    ? await readCapped(response, maxBytes)
    : await response.text();
  return contentType.includes("application/json") ||
    contentType.includes("+json")
    ? JSON.parse(text)
    : text;
}

function errorMessage(data: unknown, status: number): string {
  if (data && typeof data === "object") {
    if ("message" in data) return String(data.message);
    if ("error" in data) return String(data.error);
  }
  return `HTTP ${status}`;
}

function safeError(input: string, config: AppConfig, token?: string): string {
  let message = input;
  for (const secret of [
    token,
    config.TAILSCALE_API_KEY,
    config.TAILSCALE_OAUTH_CLIENT_SECRET,
    config.MCP_HTTP_BEARER_TOKEN,
  ]) {
    if (secret) message = message.replaceAll(secret, "[REDACTED]");
  }
  return redact(message);
}

export function createApiRequest(config: AppConfig, logger: AppLogger) {
  const oauth = new OAuthTokenProvider(config, logger);

  return async function request<T>(
    path: string,
    options: RequestOptions = {},
  ): Promise<ApiResult<T>> {
    let token: string | undefined;
    try {
      token = oauth.isConfigured()
        ? await oauth.getAccessToken()
        : config.TAILSCALE_API_KEY;
      if (!token) throw new Error("No Tailscale API credentials configured");
      const init = requestInit(token, options);
      const { response, data } = await withHttpTimeout(
        "Tailscale API request",
        config.TAILSCALE_HTTP_TIMEOUT_MS,
        async (signal) => {
          const response = await fetch(
            `${config.TAILSCALE_API_BASE_URL}/api/v2${path}`,
            { ...init, signal },
          );
          return { response, data: await readBody(response, options.maxBytes) };
        },
      );
      if (!response.ok) {
        return {
          success: false,
          error: safeError(errorMessage(data, response.status), config, token),
          statusCode: response.status,
        };
      }
      return { success: true, data: data as T, statusCode: response.status };
    } catch (error) {
      const message = safeError(
        error instanceof Error ? error.message : String(error),
        config,
        token,
      );
      logger.error("Tailscale API request failed", message);
      return { success: false, error: message, statusCode: 0 };
    }
  };
}

async function readCapped(response: Response, maxBytes: number) {
  const tooLarge = () =>
    new Error(`Tailscale API response exceeded ${maxBytes} bytes`);
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
