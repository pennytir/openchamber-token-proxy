// Unit tests: settings parsing/join, compression shapes, injection, read-tool
// exemption, bypass, filter policy. E2E: full proxy against a mock upstream.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";

import {
  DEFAULT_SETTINGS,
  joinUpstreamUrl,
  parseSettings,
  settingsFilePath,
  type TokenProxySettings,
} from "../service/settings.js";
import { compressRequest } from "../service/compress.js";
import { injectPrompts } from "../service/inject.js";
import { hasRawBypassMarker, RAW_BYPASS_MARKER } from "../service/proxy.js";

function settingsWith(overrides: Partial<TokenProxySettings> = {}): TokenProxySettings {
  return { ...structuredClone(DEFAULT_SETTINGS), ...overrides };
}

// A git-status-shaped blob that the vendored autodetect compresses hard.
const GIT_STATUS_BLOB = `On branch main
Your branch is up to date with 'origin/main'.

Changes not staged for commit:
  (use "git add <file>..." to update what will be committed)
  (use "git restore <file>..." to discard changes in working directory)
${Array.from({ length: 60 }, (_, i) => `\tmodified:   src/file${i}.ts`).join("\n")}

no changes added to commit (use "git add" and/or "git commit -a")
`;

const BIG_TOOL_RESULT = GIT_STATUS_BLOB.repeat(2);

describe("settings", () => {
  test("defaults match 9router lossy-filter policy", () => {
    const s = DEFAULT_SETTINGS;
    expect(s.rtk.filters["git-log"]).toBe(false);
    expect(s.rtk.filters["git-diff"]).toBe(false);
    expect(s.rtk.filters["grep"]).toBe(false);
    expect(s.rtk.filters["read-numbered"]).toBe(false);
    expect(s.rtk.filters["smart-truncate"]).toBe(false);
    expect(s.rtk.filters["git-status"]).toBe(true);
    expect(s.rtk.filters["ls"]).toBe(true);
  });

  test("parseSettings falls back per-field", () => {
    const s = parseSettings({ proxy: { port: "not-a-number" }, caveman: { level: "nope" } });
    expect(s.proxy.port).toBe(21778);
    expect(s.caveman.level).toBe("full");
  });

  test("joinUpstreamUrl dedupes /v1", () => {
    expect(joinUpstreamUrl("https://api.openai.com/v1", "/v1/chat/completions")).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(joinUpstreamUrl("https://api.openai.com", "/v1/chat/completions")).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(joinUpstreamUrl("https://api.acme.com/v1/", "/v1/messages")).toBe("https://api.acme.com/v1/messages");
  });
});

describe("compression", () => {
  test("openai tool message gets compressed", () => {
    const body = {
      model: "m",
      messages: [
        { role: "assistant", tool_calls: [{ id: "call_1", function: { name: "bash", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_1", content: BIG_TOOL_RESULT },
      ],
    };
    const stats = compressRequest(body, settingsWith());
    expect(stats).not.toBeNull();
    expect(stats!.hits.length).toBeGreaterThan(0);
    expect(stats!.hits[0].filter).toBe("git-status");
    expect((body.messages[1] as { content: string }).content.length).toBeLessThan(BIG_TOOL_RESULT.length);
  });

  test("anthropic tool_result gets compressed", () => {
    const body = {
      model: "m",
      messages: [
        { role: "user", content: [{ type: "tool_use", id: "tu_1", name: "bash", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: BIG_TOOL_RESULT }] },
      ],
    };
    const stats = compressRequest(body, settingsWith());
    expect(stats!.hits.length).toBeGreaterThan(0);
    expect(stats!.hits[0].shape).toBe("anthropic-string");
  });

  test("read tool results are never rewritten", () => {
    const body = {
      model: "m",
      input: [
        { type: "function_call", call_id: "c1", name: "read" },
        { type: "function_call_output", call_id: "c1", output: BIG_TOOL_RESULT },
      ],
    };
    const stats = compressRequest(body, settingsWith());
    expect(stats!.hits.length).toBe(0);
    expect((body.input[1] as { output: string }).output).toBe(BIG_TOOL_RESULT);
  });

  test("disabled rtk leaves body untouched", () => {
    const body = { messages: [{ role: "tool", tool_call_id: "x", content: BIG_TOOL_RESULT }] };
    const before = JSON.stringify(body);
    expect(compressRequest(body, settingsWith({ rtk: { ...DEFAULT_SETTINGS.rtk, enabled: false } }))).toBeNull();
    expect(JSON.stringify(body)).toBe(before);
  });

  test("filter disabled via settings passes through", () => {
    const body = {
      messages: [{ role: "tool", tool_call_id: "x", content: BIG_TOOL_RESULT }],
    };
    const filters = { ...DEFAULT_SETTINGS.rtk.filters, "git-status": false };
    const stats = compressRequest(body, settingsWith({ rtk: { ...DEFAULT_SETTINGS.rtk, filters } }));
    expect(stats!.hits.length).toBe(0);
  });

  test("error tool results preserved", () => {
    const body = {
      messages: [
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t", is_error: true, content: BIG_TOOL_RESULT }],
        },
      ],
    };
    const stats = compressRequest(body, settingsWith());
    expect(stats!.hits.length).toBe(0);
  });

  test("small results untouched", () => {
    const body = { messages: [{ role: "tool", tool_call_id: "x", content: "ok" }] };
    const stats = compressRequest(body, settingsWith());
    expect(stats!.hits.length).toBe(0);
  });
});

describe("injection", () => {
  test("caveman appends to existing system message once", () => {
    const body = { model: "m", messages: [{ role: "system", content: "You are helpful." }] };
    const s = settingsWith({ caveman: { enabled: true, level: "full" } });
    const injected = injectPrompts(body, "/v1/chat/completions", s);
    expect(injected).toEqual(["caveman:full"]);
    const once = JSON.stringify(body);
    injectPrompts(body, "/v1/chat/completions", s);
    expect(JSON.stringify(body)).toBe(once);
  });

  test("anthropic system field gets ponytail", () => {
    const body = { model: "m", system: "Base.", messages: [] };
    const s = settingsWith({ ponytail: { enabled: true, level: "lite" } });
    const injected = injectPrompts(body, "/v1/messages", s);
    expect(injected).toEqual(["ponytail:lite"]);
    expect(typeof body.system).toBe("string");
    expect((body.system as string).startsWith("Base.")).toBe(true);
  });

  test("defaults inject nothing", () => {
    const body = { model: "m", messages: [{ role: "system", content: "x" }] };
    expect(injectPrompts(body, "/v1/chat/completions", settingsWith())).toEqual([]);
  });
});

describe("raw bypass", () => {
  test("marker in the latest user message bypasses", () => {
    const body = {
      messages: [
        { role: "user", content: "earlier" },
        { role: "assistant", content: "earlier answer" },
        { role: "user", content: `keep this verbatim ${RAW_BYPASS_MARKER}` },
      ],
    };
    expect(hasRawBypassMarker(body)).toBe(true);
  });

  test("marker from an earlier turn does not bypass after an assistant reply", () => {
    const body = {
      messages: [
        { role: "user", content: `keep this verbatim ${RAW_BYPASS_MARKER}` },
        { role: "assistant", content: "done" },
        { role: "user", content: "next question" },
      ],
    };
    expect(hasRawBypassMarker(body)).toBe(false);
  });

  test("marker in a tool result of the current turn bypasses", () => {
    const body = {
      messages: [
        { role: "user", content: "earlier" },
        { role: "assistant", content: "earlier answer" },
        { role: "assistant", tool_calls: [{ id: "c1", function: { name: "skill", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: `skill loaded ${RAW_BYPASS_MARKER}` },
      ],
    };
    expect(hasRawBypassMarker(body)).toBe(true);
  });

  test("no marker, no bypass", () => {
    expect(hasRawBypassMarker({ messages: [{ role: "user", content: "plain" }] })).toBe(false);
  });
});

// ---- e2e: full proxy against a mock upstream ------------------------------

const home = mkdtempSync(join(tmpdir(), "token-proxy-test-"));
const PROXY_URL = "http://127.0.0.1:39119";
let app;
let upstreamBody: unknown;
let upstreamAuth: string | undefined;
let upstreamGzip = false;
let upstreamReset = false;
let upstreamRejectCompressed = false;
let upstreamResetCount = 0;
let upstreamRequests = 0;

const upstream = createServer((req, res) => {
  let data = "";
  req.on("data", (c) => (data += c));
  req.on("end", () => {
    upstreamAuth = req.headers.authorization;
    upstreamRequests += 1;
    try {
      upstreamBody = data ? JSON.parse(data) : null;
    } catch {
      upstreamBody = data;
    }
    if (upstreamResetCount > 0) {
      upstreamResetCount -= 1;
      req.socket.destroy();
      return;
    }
    if (upstreamRejectCompressed) {
      const sent = upstreamBody as { messages?: { role: string; content: unknown }[] } | null;
      const tool = sent?.messages?.find((m) => m.role === "tool")?.content;
      if (typeof tool === "string" && tool.length < BIG_TOOL_RESULT.length) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "rewritten body rejected" } }));
        return;
      }
    }
    if (upstreamReset) {
      upstreamReset = false;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: partial\n\n");
      setTimeout(() => res.destroy(), 10);
      return;
    }
    const payload = JSON.stringify({ id: "x", choices: [{ message: { role: "assistant", content: "hi" } }] });
    if (upstreamGzip) {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
      res.end(gzipSync(payload));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(payload);
  });
});

beforeAll(async () => {
  // Point settings at the mock upstream before the app loads them.
  const file = settingsFilePath(home);
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      proxy: { port: 39119 },
      upstream: { baseUrl: "http://127.0.0.1:39117", apiKey: "test-key", passthroughAuth: false },
    }),
  );
  await new Promise<void>((resolve) => upstream.listen(39117, "127.0.0.1", resolve));
  const { createApp } = await import("../service/main.js");
  app = await createApp({ rpcPort: 39118, rpcToken: "test-token", home });
});

afterAll(async () => {
  await app?.stop();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  rmSync(home, { recursive: true, force: true });
});

describe("e2e proxy", () => {
  test("compresses, forwards, and logs", async () => {
    const body = {
      model: "test-model",
      messages: [
        { role: "assistant", tool_calls: [{ id: "c1", function: { name: "bash", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: BIG_TOOL_RESULT },
        { role: "user", content: "summarize" },
      ],
    };
    const response = await fetch(`${PROXY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: "x", choices: [{ message: { role: "assistant", content: "hi" } }] });

    // Upstream received the compressed body and the fixed key.
    expect(upstreamAuth).toBe("Bearer test-key");
    const sent = upstreamBody as { messages: { role: string; content: unknown }[] };
    const toolMsg = sent.messages.find((m) => m.role === "tool");
    expect((toolMsg.content as string).length).toBeLessThan(BIG_TOOL_RESULT.length);

    // Stats recorded the compression.
    const agg = app.logger.aggregates();
    expect(agg.requests).toBe(1);
    expect(agg.savedBytes).toBeGreaterThan(0);
    expect(agg.perFilter["git-status"].hits).toBe(1);
    expect(agg.perTool["bash"].calls).toBe(1);
  });

  test("bypass header skips compression", async () => {
    const body = {
      model: "m",
      messages: [
        { role: "assistant", tool_calls: [{ id: "c9", function: { name: "bash", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c9", content: BIG_TOOL_RESULT },
      ],
    };
    const before = app.logger.aggregates().requests;
    await fetch(`${PROXY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-token-proxy": "off" },
      body: JSON.stringify(body),
    });
    const toolMsg = (upstreamBody as { messages: { role: string; content: unknown }[] }).messages.find(
      (m) => m.role === "tool",
    );
    expect(toolMsg.content).toBe(BIG_TOOL_RESULT);
    expect(app.logger.aggregates().requests).toBe(before + 1);
  });

  test("raw marker skips compression for one request only", async () => {
    const body = {
      model: "m",
      messages: [
        { role: "assistant", tool_calls: [{ id: "c2", function: { name: "bash", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c2", content: BIG_TOOL_RESULT },
        { role: "user", content: `$raw ${RAW_BYPASS_MARKER}` },
      ],
    };
    await fetch(`${PROXY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const first = upstreamBody as { messages: { role: string; content: unknown }[] };
    expect(first.messages.find((m) => m.role === "tool")?.content).toBe(BIG_TOOL_RESULT);

    // The next message has no marker, so compression is back on.
    await fetch(`${PROXY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, messages: [...body.messages.slice(0, 2), { role: "user", content: "summarize" }] }),
    });
    const second = upstreamBody as { messages: { role: string; content: unknown }[] };
    expect((second.messages.find((m) => m.role === "tool")?.content as string).length).toBeLessThan(BIG_TOOL_RESULT.length);
  });

  test("raw retry when upstream rejects the rewritten body", async () => {
    upstreamRejectCompressed = true;
    upstreamRequests = 0;
    try {
      const response = await fetch(`${PROXY_URL}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "m",
          messages: [
            { role: "assistant", tool_calls: [{ id: "c3", function: { name: "bash", arguments: "{}" } }] },
            { role: "tool", tool_call_id: "c3", content: BIG_TOOL_RESULT },
          ],
        }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("x-token-proxy-failover")).toBe("raw");
      expect(upstreamRequests).toBe(2);
      const sent = upstreamBody as { messages: { role: string; content: unknown }[] };
      expect(sent.messages.find((m) => m.role === "tool")?.content).toBe(BIG_TOOL_RESULT);
    } finally {
      upstreamRejectCompressed = false;
    }
  });

  test("hard failure bypasses until the next successful response", async () => {
    upstreamResetCount = 2;
    const body = {
      model: "m",
      messages: [
        { role: "assistant", tool_calls: [{ id: "c4", function: { name: "bash", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c4", content: BIG_TOOL_RESULT },
      ],
    };
    const first = await fetch(`${PROXY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(first.status).toBe(502);
    expect(await first.text()).toContain("without the proxy");

    // Breaker open: the next request is forwarded raw.
    const second = await fetch(`${PROXY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(second.status).toBe(200);
    const rawSent = upstreamBody as { messages: { role: string; content: unknown }[] };
    expect(rawSent.messages.find((m) => m.role === "tool")?.content).toBe(BIG_TOOL_RESULT);

    // A successful response closes the breaker.
    await fetch(`${PROXY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const compressed = upstreamBody as { messages: { role: string; content: unknown }[] };
    expect((compressed.messages.find((m) => m.role === "tool")?.content as string).length).toBeLessThan(
      BIG_TOOL_RESULT.length,
    );
  });

  test("gzip upstream response is not re-labeled for the client", async () => {
    upstreamGzip = true;
    try {
      const response = await fetch(`${PROXY_URL}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
      });
      expect(response.headers.get("content-encoding")).toBeNull();
      expect(await response.json()).toEqual({ id: "x", choices: [{ message: { role: "assistant", content: "hi" } }] });
    } finally {
      upstreamGzip = false;
    }
  });

  test("upstream reset mid-stream keeps the proxy alive", async () => {
    upstreamReset = true;
    await fetch(`${PROXY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
    })
      .then((r) => r.text())
      .catch(() => undefined);

    const response = await fetch(`${PROXY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: "x", choices: [{ message: { role: "assistant", content: "hi" } }] });
  });

  test("rpc health and settings with auth", async () => {
    const denied = await fetch("http://127.0.0.1:39118/rpc/health");
    expect(denied.status).toBe(401);
    const ok = await fetch("http://127.0.0.1:39118/rpc/health", {
      headers: { authorization: "Bearer test-token" },
    });
    expect(ok.status).toBe(200);
    const envelope = (await ok.json()) as { success: boolean; data: { proxyRunning: boolean } };
    expect(envelope.success).toBe(true);
    expect(envelope.data.proxyRunning).toBe(true);

    const put = await fetch("http://127.0.0.1:39118/rpc/settings", {
      method: "PUT",
      headers: { authorization: "Bearer test-token", "Content-Type": "application/json" },
      body: JSON.stringify({ proxy: { port: 39119 }, caveman: { enabled: true, level: "ultra" } }),
    });
    const saved = (await put.json()) as { success: boolean; data: { caveman: { enabled: boolean }; upstream: { hasApiKey: boolean } } };
    expect(saved.success).toBe(true);
    expect(saved.data.caveman.enabled).toBe(true);
    expect(saved.data.upstream.hasApiKey).toBe(true); // key survived the masked round-trip
  });
});
