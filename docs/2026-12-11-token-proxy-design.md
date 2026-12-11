# token-proxy — design

Date: 2026-12-11
Issue: #1
Status: approved in conversation (user requested the build twice; scope confirmed: token-saver proxy with settings, stats, and tool-call logging, "replicate exactly like 9router").

## Intent and why

9router's token savings come from an HTTP gateway that rewrites LLM request
bodies — compressing `tool_result` content before the provider sees it. Our
existing stack only compresses at shell-command level (rtk/snip plugins), which
never touches results already sitting in history and misses every non-shell
tool. The user asked for the 9router approach as an OpenChamber extension: a
request-level proxy with per-feature settings, logged stats, and tool-call
visibility.

## Goals

- Compress tool_result content in every request body (OpenAI chat, OpenAI
  Responses, Anthropic shapes) with 9router's exact pipeline and defaults.
- Settings panel: upstream (base URL, optional key, passthrough auth), RTK
  (toggles + size thresholds + per-filter switches), caveman/ponytail (toggle +
  level), logging controls.
- Stats + logs: per-request bytes in/out/saved, per-filter hits, per-tool
  counts, recent request log, tool-call log, JSONL persistence.
- Bypass header for one-off raw requests.

## Non-goals

- Multi-provider routing, fallback tiers, OAuth, quota tracking (the rest of
  9router) — the user scoped to the token-saver proxy.
- Kiro/Gemini wire shapes (OpenCode never emits them).
- Persisting request/response bodies.

## Anti-goals

- Breaking OpenCode when the proxy is down: OpenCode points at the proxy by
  choice; failures return clear 502s from the proxy itself.
- Storing the API key where the panel can read it.

## Approaches considered

1. **OpenChamber extension with host service** (chosen) — the only extension
   surface that can hold a long-lived HTTP listener; panel gets the settings UI
   for free; RPC auth comes from the host. Pattern proven by
   magic-context-sidebar and memory-graph-ui.
2. **Standalone daemon + separate panel** — same code outside the extension
   system; loses host-managed lifecycle, auth, and the panel home.
3. **rtk llm-proxy (the Rust daemon)** — separate license, separate download,
   no settings UI we control; rejected.

## How it works

- `service/proxy.ts` — loopback HTTP server on a fixed port (default 21778).
  Reads the body, compresses tool results, injects enabled prompts, forwards to
  the upstream with the client's auth (passthrough default), streams the
  response back through a byte counter, logs one entry per request.
- `service/compress.ts` — port of 9router `rtk/index.js` trimmed to three wire
  shapes; filter selection policy moved from the vendored `DISABLED_FILTERS`
  constant into user settings (defaults identical).
- `service/inject.ts` — port of 9router `systemInject.js` for the same three
  shapes; idempotent segment-append.
- `service/rpc.ts` — panel RPC on the host-assigned port; Bearer token; masks
  the API key; PUT merges a blank key as "keep stored".
- `service/logging.ts` — aggregates + rings, snapshot to `stats.json`, append
  JSONL; restarts restore totals from the snapshot.
- `panel/` — four tabs (Overview / Requests / Tool Calls / Settings) over the
  RPC routes.

## Decisions

- Caveman/ponytail default **off** in the proxy: the local OpenCode plugins
  already inject every turn; double injection would bloat prompts. User can
  flip the proxy copies on and disable the local plugins.
- The five lossy filters stay off by default, matching 9router's
  `DISABLED_FILTERS` — but exposed as settings toggles.
- `accept-encoding` is stripped so response byte counts are honest.
- Auth is passthrough-first: no secret needs storing to use the proxy.

## Tests

`bun test`: settings defaults/parse/join; compression across all three wire
shapes; read-tool and error-result exemptions; disabled-feature passthrough;
per-filter settings policy; injection idempotency; e2e against a mock upstream
(compress→forward→stream→stats→bypass header→RPC auth round-trip).
