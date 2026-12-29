import { spawn } from "node:child_process";
import type { AppLogger } from "../observability/logger.js";
import { redact } from "../observability/redaction.js";
import {
  validateRoutes,
  validateStringInput,
  validateTarget,
} from "../utils.js";

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export interface CliResult<T = string> {
  success: boolean;
  data?: T;
  error?: string;
  stderr?: string;
  limitExceeded?: boolean;
}

export class TailscaleCliClient {
  constructor(
    private readonly cliPath: string,
    private readonly logger: AppLogger,
    private readonly timeoutMs: number,
  ) {}

  async isAvailable(): Promise<boolean> {
    const result = await this.execute(["version"]);
    return result.success;
  }

  async status(): Promise<CliResult<unknown>> {
    return this.readJson(["status", "--json"]);
  }

  async lockStatus(): Promise<CliResult<unknown>> {
    return this.readJson(["lock", "status", "--json"]);
  }

  private async readJson(args: string[]): Promise<CliResult<unknown>> {
    const result = await this.execute(args);
    if (!result.success) {
      return result;
    }

    try {
      return {
        success: true,
        data: JSON.parse(result.data ?? "{}"),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async listDevices(): Promise<CliResult<unknown[]>> {
    const status = await this.status();
    if (!status.success) {
      return status as CliResult<unknown[]>;
    }

    const record = status.data as Record<string, unknown>;
    const peers =
      record.Peer && typeof record.Peer === "object"
        ? Object.values(record.Peer)
        : [];

    return { success: true, data: peers };
  }

  async connect(options: {
    loginServer?: string;
    acceptRoutes?: boolean;
    acceptDns?: boolean;
    hostname?: string;
    advertiseRoutes?: string[];
    authKey?: string;
  }): Promise<CliResult> {
    const args = ["up"];

    if (options.loginServer) {
      validateStringInput(options.loginServer, "loginServer");
      args.push("--login-server", options.loginServer);
    }
    if (options.acceptRoutes !== undefined) {
      args.push(`--accept-routes=${options.acceptRoutes}`);
    }
    if (options.acceptDns !== undefined) {
      args.push(`--accept-dns=${options.acceptDns}`);
    }
    if (options.hostname) {
      validateStringInput(options.hostname, "hostname");
      args.push("--hostname", options.hostname);
    }
    if (options.advertiseRoutes?.length) {
      validateRoutes(options.advertiseRoutes);
      args.push("--advertise-routes", options.advertiseRoutes.join(","));
    }
    if (options.authKey) {
      validateStringInput(options.authKey, "authKey");
      args.push("--authkey", options.authKey);
    }

    return this.execute(args);
  }

  async disconnect(): Promise<CliResult> {
    return this.execute(["down"]);
  }

  async ping(target: string, count: number): Promise<CliResult> {
    validateTarget(target);
    return this.execute(["ping", `--c=${count}`, "--timeout=1s", target]);
  }

  async version(): Promise<CliResult> {
    return this.execute(["version"]);
  }

  async setExitNode(nodeId?: string): Promise<CliResult> {
    if (nodeId) {
      validateTarget(nodeId);
      return this.execute(["set", "--exit-node", nodeId]);
    }
    return this.execute(["set", "--exit-node="]);
  }

  private async execute(args: string[]): Promise<CliResult> {
    this.logger.debug(
      "Executing Tailscale CLI",
      redact([this.cliPath, ...args]),
    );

    return new Promise<CliResult>((resolve, reject) => {
      const proc = spawn(this.cliPath, args, {
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        env: Object.fromEntries(
          Object.entries(process.env).filter(
            ([key]) => !/^(TAILSCALE|MCP)_/i.test(key),
          ),
        ),
      });

      let stopped = false;
      const stop = (error: string) => {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        resolve({ success: false, limitExceeded: true, error });
        proc.kill("SIGKILL");
        // A wrapper may leave descendants holding its pipes open.
        proc.stdout.destroy();
        proc.stderr.destroy();
      };
      const timer = setTimeout(() => {
        stop(`tailscale ${args[0]} timed out after ${this.timeoutMs} ms`);
      }, this.timeoutMs);

      let bytes = 0;
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      function collect(output: Buffer[], chunk: Buffer) {
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT_BYTES) {
          stop(`tailscale ${args[0]} exceeded the 16 MiB output limit`);
          return;
        }
        output.push(chunk);
      }
      proc.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
      proc.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
      proc.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      proc.once("close", (code) => {
        clearTimeout(timer);
        if (stopped) return;
        // CLI stderr may echo arguments (e.g. auth keys).
        const safeStderr = redact(
          Buffer.concat(stderr).toString("utf8").trim(),
        );
        if (code !== 0) {
          resolve({
            success: false,
            error: safeStderr || `tailscale exited with code ${code ?? -1}`,
            stderr: safeStderr,
          });
          return;
        }

        resolve({
          success: true,
          data: Buffer.concat(stdout).toString("utf8").trim(),
          stderr: safeStderr || undefined,
        });
      });
    }).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      const stderr = redact(`Failed to execute ${this.cliPath}: ${message}`);
      return { success: false, error: stderr, stderr };
    });
  }
}
