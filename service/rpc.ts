// Panel-facing RPC on the OpenChamber-assigned service port.
//
// Every route requires `Authorization: Bearer ${OPENCHAMBER_SERVICE_TOKEN}`
// and answers the { success, data } / { success, error } envelope the panel
// SDK expects. Routes:
//   GET  /rpc/health
//   GET  /rpc/settings          (apiKey masked)
//   PUT  /rpc/settings          (empty apiKey keeps the stored one)
//   POST /rpc/test-upstream     (probes baseUrl + /models)
//   GET  /rpc/stats
//   GET  /rpc/requests?limit=N
//   GET  /rpc/tool-calls?limit=N
//   POST /rpc/reset-stats

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import type { Logger } from "./logging.js";
import { joinUpstreamUrl, type TokenProxySettings } from "./settings.js";
import type { ProxyHandle } from "./proxy.js";

const MAX_RPC_BODY_BYTES = 64 * 1024;

export type RpcDeps = {
  port: number;
  token: string;
  settings: () => TokenProxySettings;
  updateSettings: (next: TokenProxySettings) => Promise<void> | void;
  logger: Logger;
  proxyRunning: () => boolean;
};

export type RpcHandle = {
  server: Server;
  start(): Promise<void>;
  stop(): Promise<void>;
};

function hasBearer(header: string | undefined, token: string): boolean {
  return header === `Bearer ${token}`;
}

function writeEnvelope(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function ok(res: ServerResponse, data: unknown): void {
  writeEnvelope(res, 200, { success: true, data });
}

function fail(res: ServerResponse, status: number, message: string): void {
  writeEnvelope(res, status, { success: false, error: message });
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_RPC_BODY_BYTES) {
        request.destroy();
        reject(new Error("RPC body too large"));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

/** Settings as the panel may see them — the key never leaves the service. */
export function maskedSettings(settings: TokenProxySettings): TokenProxySettings & { upstream: { baseUrl: string; apiKey: string; passthroughAuth: boolean; hasApiKey: boolean } } {
  return {
    ...structuredClone(settings),
    upstream: {
      baseUrl: settings.upstream.baseUrl,
      apiKey: "",
      passthroughAuth: settings.upstream.passthroughAuth,
      hasApiKey: settings.upstream.apiKey !== "",
    },
  };
}

export function createRpc(deps: RpcDeps): RpcHandle {
  const { port, token, settings, updateSettings, logger } = deps;

  const server = createServer((req, res) => {
    void route(req, res).catch((error: Error) => fail(res, 500, error.message));
  });

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!hasBearer(req.headers.authorization, token)) {
      fail(res, 401, "Unauthorized");
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (path === "/rpc/health") {
      ok(res, { ok: true, proxyRunning: deps.proxyRunning(), proxyPort: settings().proxy.port });
      return;
    }

    if (path === "/rpc/settings" && method === "GET") {
      ok(res, maskedSettings(settings()));
      return;
    }

    if (path === "/rpc/settings" && method === "PUT") {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      const current = settings();
      const merged = {
        ...body,
        upstream: {
          ...(typeof body.upstream === "object" && body.upstream !== null ? (body.upstream as Record<string, unknown>) : {}),
          apiKey:
            typeof (body.upstream as { apiKey?: unknown } | undefined)?.apiKey === "string" &&
            (body.upstream as { apiKey: string }).apiKey !== ""
              ? (body.upstream as { apiKey: string }).apiKey
              : current.upstream.apiKey,
        },
      };
      await updateSettings(merged as unknown as TokenProxySettings);
      ok(res, maskedSettings(settings()));
      return;
    }

    if (path === "/rpc/test-upstream" && method === "POST") {
      const current = settings();
      if (current.upstream.baseUrl === "") {
        fail(res, 400, "Upstream base URL is not set");
        return;
      }
      const headers: Record<string, string> = {};
      if (current.upstream.apiKey) headers.authorization = `Bearer ${current.upstream.apiKey}`;
      try {
        const probe = await fetch(joinUpstreamUrl(current.upstream.baseUrl, "/v1/models"), {
          headers,
          signal: AbortSignal.timeout(8000),
        });
        ok(res, { reachable: probe.status < 500, status: probe.status });
      } catch (error) {
        ok(res, { reachable: false, status: 0, message: (error as Error).message });
      }
      return;
    }

    if (path === "/rpc/stats" && method === "GET") {
      const agg = logger.aggregates();
      const totalIn = agg.bytesIn;
      const savedPct = totalIn > 0 ? Math.round((agg.savedBytes / totalIn) * 1000) / 10 : 0;
      ok(res, { ...agg, savedPct, proxyRunning: deps.proxyRunning() });
      return;
    }

    if (path === "/rpc/requests" && method === "GET") {
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 100), 1000);
      ok(res, logger.requestLog().slice(0, limit));
      return;
    }

    if (path === "/rpc/tool-calls" && method === "GET") {
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 100), 1000);
      ok(res, logger.toolCallLog().slice(0, limit));
      return;
    }

    if (path === "/rpc/reset-stats" && method === "POST") {
      logger.reset();
      ok(res, { reset: true });
      return;
    }

    fail(res, 404, `No route: ${method} ${path}`);
  }

  return {
    server,
    start() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => resolve());
      });
    },
    stop() {
      return new Promise((resolve) => {
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        server.close(() => resolve());
        setTimeout(resolve, 250);
      });
    },
  };
}
