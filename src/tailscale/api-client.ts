import type { AppConfig } from "../config/env.js";
import type { AppLogger } from "../observability/logger.js";
import { redact } from "../observability/redaction.js";
import { withHttpTimeout } from "./http-timeout.js";
import { OAuthTokenProvider } from "./oauth-token-provider.js";

// The audit log endpoint returns the whole window unpaginated.
const AUDIT_LOG_MAX_BYTES = 16 * 1024 * 1024;

export interface ApiResult<T> {
  success: boolean;
  data?: T;
  error?: string;
  statusCode?: number;
}

export class TailscaleApiClient {
  private readonly oauth: OAuthTokenProvider;

  constructor(
    private readonly config: AppConfig,
    private readonly logger: AppLogger,
  ) {
    this.oauth = new OAuthTokenProvider(config, logger);
  }

  async listDevices(
    options: { includeRoutes?: boolean } = {},
  ): Promise<ApiResult<unknown[]>> {
    const fields = options.includeRoutes ? "?fields=all" : "";
    const result = await this.request<{ devices?: unknown[] }>(
      `/tailnet/${this.tailnet}/devices${fields}`,
    );
    if (!result.success) {
      return result as ApiResult<unknown[]>;
    }
    if (!Array.isArray(result.data?.devices))
      return { success: false, error: "Invalid device inventory response" };
    return { ...result, data: result.data.devices };
  }

  async getDevice(deviceId: string): Promise<ApiResult<unknown>> {
    return this.request(`/device/${encodeURIComponent(deviceId)}`);
  }

  async setDeviceAuthorized(
    deviceId: string,
    authorized: boolean,
  ): Promise<ApiResult<unknown>> {
    return this.request(`/device/${encodeURIComponent(deviceId)}/authorized`, {
      method: "POST",
      json: { authorized },
    });
  }

  async deleteDevice(deviceId: string): Promise<ApiResult<unknown>> {
    return this.request(`/device/${encodeURIComponent(deviceId)}`, {
      method: "DELETE",
    });
  }

  async expireDeviceKey(deviceId: string): Promise<ApiResult<unknown>> {
    return this.request(`/device/${encodeURIComponent(deviceId)}/expire`, {
      method: "POST",
    });
  }

  async getDeviceRoutes(deviceId: string): Promise<ApiResult<unknown>> {
    return this.request(`/device/${encodeURIComponent(deviceId)}/routes`);
  }

  async setDeviceRoutes(
    deviceId: string,
    routes: string[],
  ): Promise<ApiResult<unknown>> {
    return this.request(`/device/${encodeURIComponent(deviceId)}/routes`, {
      method: "POST",
      json: { routes },
    });
  }

  async configurationLogs(start: string, end: string) {
    const query = new URLSearchParams({ start, end });
    return this.request<unknown>(
      `/tailnet/${this.tailnet}/logging/configuration?${query}`,
      { maxBytes: AUDIT_LOG_MAX_BYTES },
    );
  }

  async getACL(): Promise<ApiResult<string>> {
    return this.request(`/tailnet/${this.tailnet}/acl`, {
      accept: "application/hujson",
    });
  }

  async updateACL(aclConfig: string): Promise<ApiResult<unknown>> {
    return this.request(`/tailnet/${this.tailnet}/acl`, {
      method: "POST",
      body: aclConfig,
      contentType: "application/hujson",
    });
  }

  async validateACL(aclConfig: string): Promise<ApiResult<unknown>> {
    return this.request(`/tailnet/${this.tailnet}/acl/validate`, {
      method: "POST",
      body: aclConfig,
      contentType: "application/hujson",
    });
  }

  async getDNSNameservers(): Promise<ApiResult<unknown>> {
    return this.request(`/tailnet/${this.tailnet}/dns/nameservers`);
  }

  async setDNSNameservers(nameservers: string[]): Promise<ApiResult<unknown>> {
    return this.request(`/tailnet/${this.tailnet}/dns/nameservers`, {
      method: "POST",
      json: { dns: nameservers },
    });
  }

  async getDNSPreferences(): Promise<ApiResult<unknown>> {
    return this.request(`/tailnet/${this.tailnet}/dns/preferences`);
  }

  async setDNSPreferences(magicDNS: boolean): Promise<ApiResult<unknown>> {
    return this.request(`/tailnet/${this.tailnet}/dns/preferences`, {
      method: "POST",
      json: { magicDNS },
    });
  }

  async getDNSSearchPaths(): Promise<ApiResult<unknown>> {
    return this.request(`/tailnet/${this.tailnet}/dns/searchpaths`);
  }

  async setDNSSearchPaths(searchPaths: string[]): Promise<ApiResult<unknown>> {
    return this.request(`/tailnet/${this.tailnet}/dns/searchpaths`, {
      method: "POST",
      json: { searchPaths },
    });
  }

  async listAuthKeys(): Promise<ApiResult<unknown>> {
    return this.request(`/tailnet/${this.tailnet}/keys`);
  }

  async createAuthKey(keyConfig: unknown): Promise<ApiResult<unknown>> {
    return this.request(`/tailnet/${this.tailnet}/keys`, {
      method: "POST",
      json: keyConfig,
    });
  }

  async deleteAuthKey(keyId: string): Promise<ApiResult<unknown>> {
    return this.request(
      `/tailnet/${this.tailnet}/keys/${encodeURIComponent(keyId)}`,
      {
        method: "DELETE",
      },
    );
  }

  async getTailnetSettings(): Promise<ApiResult<unknown>> {
    return this.request(`/tailnet/${this.tailnet}/settings`);
  }

  async setTailnetSettings(settings: unknown): Promise<ApiResult<unknown>> {
    return this.request(`/tailnet/${this.tailnet}/settings`, {
      method: "POST",
      json: settings,
    });
  }

  async listWebhooks(): Promise<ApiResult<unknown>> {
    return this.request(`/tailnet/${this.tailnet}/webhooks`);
  }

  async createWebhook(config: unknown): Promise<ApiResult<unknown>> {
    return this.request(`/tailnet/${this.tailnet}/webhooks`, {
      method: "POST",
      json: config,
    });
  }

  async deleteWebhook(webhookId: string): Promise<ApiResult<unknown>> {
    return this.request(`/webhooks/${encodeURIComponent(webhookId)}`, {
      method: "DELETE",
    });
  }

  async testWebhook(webhookId: string): Promise<ApiResult<unknown>> {
    return this.request(`/webhooks/${encodeURIComponent(webhookId)}/test`, {
      method: "POST",
    });
  }

  async setDeviceTags(
    deviceId: string,
    tags: string[],
  ): Promise<ApiResult<unknown>> {
    return this.request(`/device/${encodeURIComponent(deviceId)}/tags`, {
      method: "POST",
      json: { tags },
    });
  }

  private get tailnet(): string {
    return encodeURIComponent(this.config.TAILSCALE_TAILNET);
  }

  private async authHeader(): Promise<string> {
    if (this.oauth.isConfigured()) {
      return `Bearer ${await this.oauth.getAccessToken()}`;
    }

    if (this.config.TAILSCALE_API_KEY) {
      return `Bearer ${this.config.TAILSCALE_API_KEY}`;
    }

    throw new Error("No Tailscale API credentials configured");
  }

  private async request<T>(
    path: string,
    options: {
      method?: string;
      json?: unknown;
      body?: BodyInit;
      accept?: string;
      contentType?: string;
      maxBytes?: number;
    } = {},
  ): Promise<ApiResult<T>> {
    let authorization = "";
    const safeError = (input: string) => {
      let message = input;
      const secrets = [
        authorization.slice("Bearer ".length),
        this.config.TAILSCALE_API_KEY,
        this.config.TAILSCALE_OAUTH_CLIENT_SECRET,
        this.config.MCP_HTTP_BEARER_TOKEN,
      ];
      for (const secret of secrets) {
        if (secret) message = message.replaceAll(secret, "[REDACTED]");
      }
      return redact(message);
    };
    try {
      authorization = await this.authHeader();
      const headers = new Headers({
        Authorization: authorization,
        Accept: options.accept ?? "application/json",
      });

      let body = options.body;
      if (options.json !== undefined) {
        headers.set("Content-Type", "application/json");
        body = JSON.stringify(options.json);
      } else if (options.contentType) {
        headers.set("Content-Type", options.contentType);
      }

      const { response, data } = await withHttpTimeout(
        "Tailscale API request",
        this.config.TAILSCALE_HTTP_TIMEOUT_MS,
        async (signal) => {
          const response = await fetch(
            `${this.config.TAILSCALE_API_BASE_URL}/api/v2${path}`,
            {
              method: options.method ?? "GET",
              signal,
              headers,
              body,
            },
          );

          const contentType = response.headers.get("content-type") ?? "";
          const text = options.maxBytes
            ? await readCapped(response, options.maxBytes)
            : await response.text();
          const data =
            contentType.includes("application/json") ||
            contentType.includes("+json")
              ? JSON.parse(text)
              : text;

          return { response, data };
        },
      );

      if (!response.ok) {
        const error =
          data && typeof data === "object" && "message" in data
            ? String(data.message)
            : data && typeof data === "object" && "error" in data
              ? String(data.error)
              : `HTTP ${response.status}`;

        return {
          success: false,
          error: safeError(error),
          statusCode: response.status,
        };
      }

      return {
        success: true,
        data: data as T,
        statusCode: response.status,
      };
    } catch (error) {
      const message = safeError(
        error instanceof Error ? error.message : String(error),
      );
      this.logger.error("Tailscale API request failed", message);
      return {
        success: false,
        error: message,
        statusCode: 0,
      };
    }
  }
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
