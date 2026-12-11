// The LLM proxy server.
//
// Listens on a fixed port (default 21778). OpenCode's provider baseURL points
// here. Every request body with tool_result content is compressed, optional
// caveman/ponytail prompts are injected, then the request forwards upstream and
// the response streams back untouched. `X-Token-Proxy: off` on a request
// bypasses compression and injection for that single call, like 9router's
// X-9Router-Token-Saver.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";

import { compressRequest } from "./compress.js";
import { injectPrompts } from "./inject.js";
import type { Logger } from "./logging.js";
import { joinUpstreamUrl, type TokenProxySettings } from "./settings.js";

const MAX_BODY_BYTES = 64 * 1024 * 1024;

export type ProxyDeps = {
  settings: () => TokenProxySettings;
  logger: Logger;
};

export type ProxyHandle = {
  server: Server;
  start(): Promise<void>;
  stop(): Promise<void>;
};

const HOP_BY_HOP = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "expect",
  "content-length", // recomputed for the rewritten body
  "accept-encoding", // identity keeps response byte counts honest
]);

// Content encodings Node's fetch decodes before the body reaches us.
const DECODED_ENCODINGS = new Set(["gzip", "deflate", "br"]);

// Upstream statuses that can mean the rewritten body itself was rejected.
const RETRY_RAW_STATUSES = new Set([400, 413, 422]);

function isDecodedEncoding(value: string): boolean {
  return value
    .split(",")
    .every((part) => DECODED_ENCODINGS.has(part.trim().toLowerCase()));
}

function readBody(request: IncomingMessage, cap: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > cap) {
        request.destroy();
        reject(new Error("Request body exceeds 64 MiB"));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function isChatPath(path: string): boolean {
  return path.endsWith("/chat/completions") || path.endsWith("/messages") || path.endsWith("/responses");
}

// The Raw skill embeds this marker. A request whose current turn carries it
// skips compression and prompt injection for that one request: the proxy is
// stateless, and the next turn no longer has the marker after the last
// assistant text, so the bypass does not persist.
export const RAW_BYPASS_MARKER = "[[openchamber-raw-bypass]]";

function messageText(msg: Record<string, unknown>): string {
  const chunks: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string") chunks.push(value);
  };
  const collectParts = (parts: unknown) => {
    if (!Array.isArray(parts)) return;
    for (const part of parts) {
      if (typeof part !== "object" || part === null) continue;
      const block = part as Record<string, unknown>;
      push(block.text);
      push(block.content);
      collectParts(block.content);
    }
  };
  push(msg.content);
  collectParts(msg.content);
  push(msg.output);
  collectParts(msg.output);
  return chunks.join("\n");
}

/** True when the marker sits after the last assistant text, i.e. in this turn. */
export function hasRawBypassMarker(body: unknown): boolean {
  if (typeof body !== "object" || body === null) return false;
  const record = body as Record<string, unknown>;
  const items = Array.isArray(record.messages)
    ? record.messages
    : Array.isArray(record.input)
      ? record.input
      : null;
  if (!items) return false;
  let lastAssistantText = -1;
  items.forEach((item, index) => {
    if (typeof item !== "object" || item === null) return;
    const msg = item as Record<string, unknown>;
    if (msg.role === "assistant" && messageText(msg).trim() !== "") lastAssistantText = index;
  });
  return items.some((item, index) => {
    if (index <= lastAssistantText || typeof item !== "object" || item === null) return false;
    return messageText(item as Record<string, unknown>).includes(RAW_BYPASS_MARKER);
  });
}

function writeJsonError(res: ServerResponse, status: number, message: string): void {
  if (!res.headersSent) {
    res.writeHead(status, { "Content-Type": "application/json" });
  }
  res.end(JSON.stringify({ error: { message, type: "token_proxy_error" } }));
}

async function forward(
  url: string,
  method: string,
  headers: Record<string, string>,
  body: Buffer,
): Promise<Response> {
  return fetch(url, {
    method,
    headers,
    body: body.length > 0 ? body : undefined,
  });
}

/**
 * Create the proxy. `start()` resolves once the port is bound; `stop()` closes.
 */
export function createProxy(deps: ProxyDeps): ProxyHandle {
  const { settings, logger } = deps;
  // Circuit breaker: after a proxy-attributable failure, requests run raw
  // until one upstream response succeeds. Nothing is written to the session.
  let rawMode = false;

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: Error) => {
      const entry = {
        ts: new Date().toISOString(),
        method: req.method ?? "?",
        path: req.url ?? "?",
        model: null,
        status: 502,
        durationMs: 0,
        bytesIn: 0,
        bytesOut: 0,
        savedBytes: 0,
        responseBytes: 0,
        filters: [] as string[],
        prompts: [] as string[],
        toolCalls: 0,
        error: error.message,
      };
      logger.recordRequest(entry);
      writeJsonError(res, 502, `token-proxy: ${error.message}`);
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = Date.now();
    const method = req.method ?? "GET";
    const path = req.url ?? "/";
    const current = settings();

    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (HOP_BY_HOP.has(key.toLowerCase())) continue;
      headers[key] = Array.isArray(value) ? value.join(", ") : String(value);
    }
    // fetch() adds its own accept-encoding when the header is absent, so ask for
    // identity explicitly: a compressed upstream body would be decoded by fetch
    // and the content-encoding header would then lie to the client.
    headers["accept-encoding"] = "identity";

    const headerBypass =
      (current.proxy.bypassHeader && req.headers[current.proxy.bypassHeader.toLowerCase()] === "off") ||
      !current.proxy.enabled;

    const raw = await readBody(req, MAX_BODY_BYTES);
    let out = raw;
    let rewrittenBody = false;

    let model: string | null = null;
    const filtersHit: string[] = [];
    const promptsHit: string[] = [];
    let toolCalls = 0;
    // Content compression only — excludes prompt-injection bytes and JSON
    // re-serialization noise, so "saved" stays honest.
    let compressionSaved = 0;

    if (raw.length > 0 && isChatPath(path)) {
      try {
        const body = JSON.parse(raw.toString("utf8")) as unknown;
        if (!headerBypass && !rawMode && !hasRawBypassMarker(body)) {
          if (body && typeof body === "object" && "model" in body && typeof (body as { model?: unknown }).model === "string") {
            model = (body as { model: string }).model;
          }

          const compress = compressRequest(body, current);
          if (compress) {
            logger.recordCompression(compress);
            const names = Array.from(new Set(compress.hits.map((h) => h.filter)));
            filtersHit.push(...names);
            toolCalls = compress.hits.length;
            compressionSaved = compress.bytesBefore - compress.bytesAfter;
          }
          promptsHit.push(...injectPrompts(body, path, current));

          const rewritten = JSON.stringify(body);
          if (rewritten !== raw.toString("utf8")) {
            out = Buffer.from(rewritten, "utf8");
            rewrittenBody = true;
          }
        }
      } catch {
        // Not JSON, or a shape we don't understand → forward untouched.
        out = raw;
      }
    }

    if (current.upstream.baseUrl === "") {
      logger.recordRequest({
        ts: new Date().toISOString(),
        method,
        path,
        model,
        status: 502,
        durationMs: Date.now() - started,
        bytesIn: raw.length,
        bytesOut: out.length,
        savedBytes: compressionSaved,
        responseBytes: 0,
        filters: filtersHit,
        prompts: promptsHit,
        toolCalls,
        error: "Upstream base URL is not configured",
      });
      writeJsonError(res, 502, "token-proxy: set the upstream base URL in the Token Proxy panel");
      return;
    }

    // Auth: passthrough wins unless disabled; a stored key fills the gap.
    if (!current.upstream.passthroughAuth && current.upstream.apiKey) {
      headers.authorization = `Bearer ${current.upstream.apiKey}`;
    } else if (!headers.authorization && current.upstream.apiKey) {
      headers.authorization = `Bearer ${current.upstream.apiKey}`;
    }

    const url = joinUpstreamUrl(current.upstream.baseUrl, path);

    const sendUpstream = (body: Buffer): Promise<Response> => {
      headers["content-length"] = String(body.length);
      return forward(url, method, headers, body);
    };

    let upstream: Response | null = null;
    let failover = false;
    let failure: Error | null = null;
    try {
      upstream = await sendUpstream(out);
      if (rewrittenBody && RETRY_RAW_STATUSES.has(upstream.status)) {
        const rejectedStatus = upstream.status;
        if (upstream.body) await upstream.body.cancel().catch(() => {});
        upstream = await sendUpstream(raw);
        failover = true;
        console.warn(`[token-proxy] upstream ${rejectedStatus} on rewritten body; retried raw`);
      }
    } catch (error) {
      failure = error as Error;
      if (rewrittenBody) {
        try {
          upstream = await sendUpstream(raw);
          failover = true;
          console.warn("[token-proxy] upstream failed on rewritten body; retried raw");
        } catch (retryError) {
          failure = retryError as Error;
        }
      }
    }

    if (!upstream) {
      // Even the raw retry failed: open the breaker so the user's retry runs
      // without the proxy until one upstream response succeeds.
      rawMode = true;
      const message = failure?.message ?? "upstream unreachable";
      logger.recordRequest({
        ts: new Date().toISOString(),
        method,
        path,
        model,
        status: 502,
        durationMs: Date.now() - started,
        bytesIn: raw.length,
        bytesOut: out.length,
        savedBytes: compressionSaved,
        responseBytes: 0,
        filters: filtersHit,
        prompts: promptsHit,
        toolCalls,
        error: `upstream failed after raw retry (${message}); proxy bypassed until next successful response`,
      });
      writeJsonError(
        res,
        502,
        `token-proxy: upstream unreachable (${message}); retry runs without the proxy until it succeeds`,
      );
      return;
    }

    const responseHeaders: Record<string, string> = {};
    upstream.headers.forEach((value, key) => {
      const name = key.toLowerCase();
      if (HOP_BY_HOP.has(name)) return;
      // fetch() already decoded a compressed body; forwarding the header makes
      // the client try to decode plain bytes again and tear the request down.
      if (name === "content-encoding" && isDecodedEncoding(value)) return;
      responseHeaders[key] = value;
    });
    if (failover) responseHeaders["x-token-proxy-failover"] = "raw";

    res.writeHead(upstream.status, responseHeaders);

    let responseBytes = 0;
    let responseHead = "";
    let streamFailed = false;
    if (upstream.body) {
      const counter = new TransformCounter(
        (n) => {
          responseBytes += n;
        },
        (chunk) => {
          if (responseHead.length < 1000) responseHead += chunk.subarray(0, 1000 - responseHead.length).toString("utf8");
        },
      );
      const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
      // pipe() forwards data, not errors: one unhandled upstream reset would
      // throw out of the host process and kill every in-flight connection.
      const fail = () => {
        streamFailed = true;
        if (rewrittenBody) rawMode = true;
        nodeStream.destroy();
        counter.destroy();
        if (!res.writableEnded) res.destroy();
      };
      nodeStream.on("error", fail);
      counter.on("error", fail);
      res.on("error", fail);
      res.on("close", () => {
        nodeStream.destroy();
        counter.destroy();
      });
      nodeStream.pipe(counter).pipe(res);
      await new Promise<void>((resolve) => {
        counter.on("end", resolve);
        counter.on("error", resolve);
        counter.on("close", resolve);
      });
    } else {
      res.end();
    }

    // Close the breaker only after a whole response succeeded.
    if (rawMode && upstream.status < 400 && !streamFailed) rawMode = false;

    logger.recordRequest({
      ts: new Date().toISOString(),
      method,
      path,
      model,
      status: upstream.status,
      durationMs: Date.now() - started,
      bytesIn: raw.length,
      bytesOut: failover ? raw.length : out.length,
      savedBytes: failover ? 0 : compressionSaved,
      responseBytes,
      filters: filtersHit,
      prompts: promptsHit,
      toolCalls,
      error: streamFailed
        ? rewrittenBody
          ? "upstream stream failed; proxy bypassed until next successful response"
          : "upstream stream failed"
        : upstream.status >= 400
          ? responseHead.trim().slice(0, 500)
          : failover
            ? "failover: retried raw"
            : null,
    });
  }

  return {
    server,
    start() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(settings().proxy.port, "127.0.0.1", () => resolve());
      });
    },
    stop() {
      return new Promise((resolve) => {
        // Node 18.2+: drop keep-alive sockets so close() isn't held up.
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        server.close(() => resolve());
        setTimeout(resolve, 250);
      });
    },
  };
}

import { Transform } from "node:stream";

class TransformCounter extends Transform {
  constructor(
    private onChunk: (n: number) => void,
    private onHead?: (chunk: Buffer) => void,
  ) {
    super();
  }
  override _transform(chunk: Buffer, _encoding: string, callback: () => void): void {
    this.onChunk(chunk.length);
    this.onHead?.(chunk);
    this.push(chunk);
    callback();
  }
}
