import type { AppConfig } from "../config/env.js";
import type { AppLogger } from "../observability/logger.js";
import { type ApiResult, createApiRequest } from "./api-request.js";

export type { ApiResult } from "./api-request.js";

// The audit log endpoint returns the whole window unpaginated.
const AUDIT_LOG_MAX_BYTES = 16 * 1024 * 1024;

export class TailscaleApiClient {
  private readonly request: ReturnType<typeof createApiRequest>;

  constructor(
    private readonly config: AppConfig,
    logger: AppLogger,
  ) {
    this.request = createApiRequest(config, logger);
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

  async configurationLogs(start: string, end: string, events: string[] = []) {
    const query = new URLSearchParams({ start, end });
    for (const event of events) query.append("event", event);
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

  async getDNSConfiguration(): Promise<ApiResult<unknown>> {
    return this.request(`/tailnet/${this.tailnet}/dns/configuration`);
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

  async listOrganizationTailnets(cursor?: string): Promise<ApiResult<unknown>> {
    const query = cursor ? `?${new URLSearchParams({ cursor })}` : "";
    return this.request(`/organizations/-/tailnets${query}`);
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
}
