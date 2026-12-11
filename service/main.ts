// Token-proxy service entrypoint.
//
// Two servers:
//   1. RPC on ${OPENCHAMBER_SERVICE_PORT} — panel-facing, host-assigned,
//      Bearer-token auth, { success, data } envelopes.
//   2. The LLM proxy on the configured fixed port (default 21778) — OpenCode's
//      provider baseURL points here.
//
// Settings live in ~/.config/openchamber/extensions/token-proxy.json and hot-
// reload: a settings PUT re-reads them, and a proxy.port change rebinds the
// proxy server.

import { homedir } from "node:os";

import { createProxy, type ProxyHandle } from "./proxy.js";
import { createRpc, type RpcHandle } from "./rpc.js";
import { createLogger, type Logger } from "./logging.js";
import { loadSettings, parseSettings, saveSettings, type TokenProxySettings } from "./settings.js";

export type AppOptions = {
  rpcPort: number;
  rpcToken: string;
  home?: string;
};

export type App = {
  rpc: RpcHandle;
  proxy: ProxyHandle;
  logger: Logger;
  settings(): TokenProxySettings;
  updateSettings(next: unknown): Promise<void>;
  stop(): Promise<void>;
};

/**
 * Build the whole app. Exported for tests; the module entry below starts it
 * from environment variables when OpenChamber launches the service.
 */
export async function createApp(options: AppOptions): Promise<App> {
  const home = options.home ?? homedir();

  let settings = loadSettings(home);
  const logger = createLogger(() => settings, home);

  const rpc = createRpc({
    port: options.rpcPort,
    token: options.rpcToken,
    settings: () => settings,
    updateSettings: (next) => updateSettings(next),
    logger,
    proxyRunning: () => proxyActive,
  });

  let proxy = createProxy({ settings: () => settings, logger });
  let proxyActive = false;

  async function bindProxy(fresh: ProxyHandle): Promise<void> {
    if (!settings.proxy.enabled) {
      proxyActive = false;
      return;
    }
    await fresh.start();
    proxyActive = true;
  }

  await bindProxy(proxy);

  async function updateSettings(next: unknown): Promise<void> {
    const previousPort = settings.proxy.port;
    const previousEnabled = settings.proxy.enabled;
    const merged = parseSettings(next);
    // parseSettings defaults a missing apiKey to "" — preserve the stored one
    // (maskedSettings already sends "" for it, and rpc.ts pre-merges the key).
    if (typeof next === "object" && next !== null) {
      const upstream = (next as { upstream?: { apiKey?: unknown } }).upstream;
      if (upstream === undefined || upstream.apiKey === undefined || upstream.apiKey === "") {
        merged.upstream.apiKey = settings.upstream.apiKey;
      }
    }
    settings = merged;
    saveSettings(settings, home);

    const portChanged = settings.proxy.port !== previousPort;
    const enabledChanged = settings.proxy.enabled !== previousEnabled;
    if (portChanged || enabledChanged) {
      const old = proxy;
      proxy = createProxy({ settings: () => settings, logger });
      await bindProxy(proxy);
      await old.stop();
    }
  }

  await rpc.start();

  return {
    rpc,
    proxy,
    logger,
    settings: () => settings,
    updateSettings,
    stop: async () => {
      await rpc.stop();
      await proxy.stop();
      proxyActive = false;
    },
  };
}

// ---- module entry ---------------------------------------------------------

function requireEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== "string" || value === "") {
    throw new Error(`${name} is required`);
  }
  return value;
}

function isMain(): boolean {
  // Works under both plain node and the bundled service.
  const entry = process.argv[1];
  if (!entry) return false;
  const self = import.meta.url.replace("file://", "");
  return entry.replace(/\.js$/, "") === self.replace(/\.js$/, "");
}

if (isMain()) {
  const port = Number(requireEnv("OPENCHAMBER_SERVICE_PORT"));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error("OPENCHAMBER_SERVICE_PORT must be a valid TCP port");
  }
  const token = requireEnv("OPENCHAMBER_SERVICE_TOKEN");

  createApp({ rpcPort: port, rpcToken: token }).then(
    (app) => {
      console.log(
        `[token-proxy] rpc on ${port}, proxy ${app.settings().proxy.enabled ? `on ${app.settings().proxy.port}` : "disabled"}`,
      );
      const shutdown = () => {
        void app.stop().then(() => process.exit(0));
      };
      process.on("SIGTERM", shutdown);
      process.on("SIGINT", shutdown);
    },
    (error: Error) => {
      console.error(`[token-proxy] failed to start: ${error.message}`);
      process.exit(1);
    },
  );
}
