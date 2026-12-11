# openchamber-token-proxy

**Token-saver proxy extension for [OpenChamber](https://openchamber.ai)** — an HTTP
gateway between OpenCode and your LLM provider that compresses `tool_result`
content in every request, optionally injects caveman/ponytail prompts, and logs
savings per request, per filter, and per tool call.

A faithful port of [9router](https://github.com/decolua/9router)'s RTK token-saver
layer (`open-sse/rtk`, MIT) as an OpenChamber extension, with a settings panel
9router hides behind its dashboard.

```
OpenCode ──http://127.0.0.1:21778/v1──▶ token-proxy service
                                          │  • compress tool_result (RTK filters)
                                          │  • inject caveman / ponytail prompts
                                          │  • log stats + tool calls
                                          ▼
                                     real provider endpoint
```

## What it does per request

- **RTK compression** — walks the request body (OpenAI chat `messages[]`, OpenAI
  Responses `input[]`, Anthropic `tool_result` blocks), normalizes ANSI/progress
  redraws, auto-detects the output shape (git status/diff/log, grep, find, ls,
  tree, pytest, go test, build output, dedup logs), and compresses it. Read-tool
  results and error results are never rewritten. Same pipeline, defaults, and
  Rust-parity caps as 9router.
- **Caveman / Ponytail injection** — appends the 9router prompt levels into the
  system message. **Default off**: the local OpenCode caveman and ponytail
  plugins already inject every turn. Flip them on here if you want the proxy to
  own injection instead (then disable the local plugins to avoid doubles).
- **Failover** — when a rewritten request is rejected (400/413/422) or the
  upstream call fails, the proxy retries once with the original body. If that
  fails too, chat requests run raw until one upstream response succeeds. The
  session content is never modified; the response carries
  `x-token-proxy-failover: raw` and the panel log records it.
- **Bypass** — send header `X-Token-Proxy: off` on any request to skip
  compression and injection for that call. The `raw` skill does the same for
  one message: its `[[openchamber-raw-bypass]]` marker in the current turn
  skips the proxy for that request only.
- **Logging** — every request records bytes in/out/saved, filters hit, prompts
  injected, tool-call count, upstream status, duration. Aggregates per filter
  and per tool. JSONL history + stats snapshot in
  `~/.local/share/openchamber-token-proxy/`.

## Panel

| Tab | Shows |
|---|---|
| Overview | Request/failure counts, bytes saved (with %), per-filter and per-tool tables, last error |
| Requests | Recent request log (time, model, status, in/out/saved bytes, filters, prompts, errors) |
| Tool Calls | Per-tool-call compression log (tool, wire shape, filter, bytes) |
| Settings | Everything below |

## Settings

Persisted at `~/.config/openchamber/extensions/token-proxy.json`; editable in
the panel, hot-reloaded by the service.

| Section | Keys |
|---|---|
| Proxy | `enabled`, `port` (default 21778), `bypassHeader` |
| Upstream | `baseUrl` (the real provider endpoint; a duplicated `/v1` is tolerated), `apiKey` (optional; masked in the panel), `passthroughAuth` (forward the client's own Authorization header — default on, so no key needs storing) |
| RTK | `enabled`, `minCompressSize` (500), `rawCap` (10 MiB), `normalizeMinChars` (400), and a toggle for each of the 14 filters. Defaults mirror 9router: the five lossy filters (`git-log`, `git-diff`, `grep`, `read-numbered`, `smart-truncate`) are **off**; the rest are on |
| Caveman | `enabled` (off), `level` (lite / full / ultra / wenyan-lite / wenyan / wenyan-ultra) |
| Ponytail | `enabled` (off), `level` (lite / full / ultra) |
| Logging | `requests`, `toolCalls`, `maxEntries` (500 ring), `persist` (JSONL) |

## Install

1. Open **Settings → Extensions** in OpenChamber, paste the folder path or the
   git URL:
   ```
   https://github.com/pennytir/openchamber-token-proxy.git
   ```
2. Approve the **service** capability (the proxy runs on the OpenChamber host
   with your access).
3. Open the **Token Proxy** panel → Settings → set **Upstream base URL** to your
   real provider endpoint → **Test upstream**.
4. Point OpenCode at the proxy — add a provider to `opencode.json`:
   ```json
   "token-proxy": {
     "npm": "@ai-sdk/openai-compatible",
     "name": "Token Proxy",
     "options": { "baseURL": "http://127.0.0.1:21778/v1" },
     "models": { "your-model-id": {} }
   }
   ```
   With `passthroughAuth` on, the key OpenCode already sends is forwarded
   upstream unchanged. Switch your session model to the proxy provider and
   every request flows through compression.

## Development

```bash
bun install
bun test                        # 16 unit + e2e tests
bun run build                   # panel/main.js + service/main.js (committed)
node scripts/validate-manifest.mjs
```

Ship the built `panel/main.js` and `service/main.js` — OpenChamber does not
compile TypeScript on install.

### Project structure

```
panel/
  index.html          # entry, loads main.js
  main.ts             # Overview / Requests / Tool Calls / Settings
service/
  main.ts             # entry: RPC + proxy from OPENCHAMBER_SERVICE_* env
  rpc.ts              # panel-facing RPC (Bearer auth, {success,data} envelopes)
  proxy.ts            # the LLM proxy: compress → inject → forward → stream
  compress.ts         # tool_result compression (9router rtk/index.js port)
  inject.ts           # caveman/ponytail system-prompt injection
  logging.ts          # aggregates, ring buffers, JSONL persistence
  settings.ts         # typed settings, defaults, validation, hot-reload
  rtk/                # vendored from 9router open-sse/rtk (MIT, see LICENSE-9router)
```

## Attribution

- [9router](https://github.com/decolua/9router) (MIT) — the compression
  pipeline, filters, autodetect, and caveman/ponytail prompts are ported from
  its `open-sse/rtk` module. `service/rtk/` is vendored near-verbatim.
- [RTK](https://github.com/rtk-ai/rtk) — the original Rust token-saver 9router
  ported.
- [Caveman](https://github.com/JuliusBrussee/caveman) and
  [Ponytail](https://github.com/DietrichGebert/ponytail) — the prompt styles.

## Security notes

- The RPC server binds `127.0.0.1` only and requires the host-issued
  `OPENCHAMBER_SERVICE_TOKEN` on every route.
- The proxy binds `127.0.0.1` only.
- The stored API key (if any) never returns to the panel — the settings
  response carries `hasApiKey` and an empty string.
- Request/response bodies are not persisted; only counters, paths, model names,
  filter names, and byte counts are logged.

## License

MIT — see [LICENSE](LICENSE).
