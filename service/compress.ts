// Tool-result compression for LLM request bodies.
//
// Port of 9router's open-sse/rtk/index.js (MIT), trimmed to the wire shapes
// OpenCode actually emits — OpenAI chat (messages[]), OpenAI Responses
// (input[]), and Anthropic (messages[] with tool_result blocks). Kiro and
// Gemini shapes are dropped. Filter selection policy moves from the vendored
// DISABLED_FILTERS constant into the user's settings (defaults identical).

import { detectFilter } from "./rtk/autodetect.js";
import { safeApply } from "./rtk/applyFilter.js";
import type { TokenProxySettings } from "./settings.js";

// Upstream exempts Read results from every lossy transform: changing the
// model's view of bytes on disk makes a later Edit's old_string miss.
const READ_TOOL_NAMES = new Set(["read", "read_file", "readfile", "read_file_v2", "view", "view_file"]);

const RE_ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const RE_ANSI_OSC = /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g;

export type CompressHit = {
  shape: string;
  filter: string;
  tool: string | null;
  bytesIn: number;
  bytesOut: number;
};

export type CompressStats = {
  bytesBefore: number;
  bytesAfter: number;
  hits: CompressHit[];
};

export function normalizeToolResult(text: string, minChars: number): string {
  if (typeof text !== "string" || text.length < minChars) return text;

  let out = text;
  if (out.includes("\x1b")) {
    out = out.replace(RE_ANSI_OSC, "").replace(RE_ANSI_CSI, "");
  }
  out = out.split("\n").map(normalizeLine).join("\n");

  // Never hand back something longer than the original.
  return out.length < text.length ? out : text;
}

function normalizeLine(line: string): string {
  // A progress redraw is a line containing \r: only what follows the last \r
  // was ever displayed. CRLF's trailing \r is a line ending, not a redraw.
  let l = line.endsWith("\r") ? line.slice(0, -1) : line;
  const lastCr = l.lastIndexOf("\r");
  if (lastCr !== -1) l = l.slice(lastCr + 1);
  return l.trimEnd();
}

// Map tool_call / tool_use id → tool name so Read results can be exempted.
function buildToolNameMap(items: unknown[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const msg of items) {
    if (!isRecord(msg)) continue;
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (isRecord(block) && block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
          map.set(block.id, block.name);
        }
      }
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (isRecord(tc) && typeof tc.id === "string" && isRecord(tc.function) && typeof tc.function.name === "string") {
          map.set(tc.id, tc.function.name);
        }
      }
    }
    if (msg.type === "function_call" && typeof msg.call_id === "string" && typeof msg.name === "string") {
      map.set(msg.call_id, msg.name);
    }
  }
  return map;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReadTool(name: string | null | undefined): boolean {
  return typeof name === "string" && READ_TOOL_NAMES.has(name.toLowerCase());
}

function compressText(
  text: string,
  stats: CompressStats,
  shape: string,
  toolName: string | null | undefined,
  settings: TokenProxySettings,
): string {
  const bytesIn = text.length;
  stats.bytesBefore += bytesIn;

  const { minCompressSize, rawCap, normalizeMinChars, filters } = settings.rtk;

  if (bytesIn < minCompressSize || bytesIn > rawCap) {
    stats.bytesAfter += bytesIn;
    return text;
  }

  // Never rewrite file contents the model may quote back in a later Edit.
  if (isReadTool(toolName)) {
    stats.bytesAfter += bytesIn;
    return text;
  }

  const fn = detectFilter(text);
  if (!fn) {
    stats.bytesAfter += bytesIn;
    return text;
  }

  const name = (fn as { filterName?: string }).filterName ?? fn.name ?? "unknown";
  if (filters[name] === false) {
    stats.bytesAfter += bytesIn;
    return text;
  }

  const base = normalizeToolResult(text, normalizeMinChars);
  const out = safeApply(fn, base);

  // A filter that saves nothing must not discard the normalisation.
  if (!out || out.length === 0 || out.length >= bytesIn) {
    stats.bytesAfter += bytesIn;
    return text;
  }

  stats.bytesAfter += out.length;
  stats.hits.push({ shape, filter: name, tool: toolName ?? null, bytesIn, bytesOut: out.length });
  return out;
}

function compressItems(items: unknown[], stats: CompressStats, settings: TokenProxySettings): void {
  const toolNames = buildToolNameMap(items);

  for (const msg of items) {
    if (!isRecord(msg)) continue;

    // OpenAI Responses — { type: "function_call_output", output: string | [{type:"input_text", text}] }
    if (msg.type === "function_call_output") {
      const toolName = typeof msg.call_id === "string" ? toolNames.get(msg.call_id) : undefined;
      if (typeof msg.output === "string") {
        msg.output = compressText(msg.output, stats, "openai-responses-string", toolName, settings);
      } else if (Array.isArray(msg.output)) {
        for (const part of msg.output) {
          if (isRecord(part) && part.type === "input_text" && typeof part.text === "string") {
            part.text = compressText(part.text, stats, "openai-responses-array", toolName, settings);
          }
        }
      }
      continue;
    }

    // OpenAI tool message — { role: "tool", content: string | [{type:"text", text}] }
    if (msg.role === "tool") {
      const toolName = typeof msg.tool_call_id === "string" ? toolNames.get(msg.tool_call_id) : undefined;
      if (typeof msg.content === "string") {
        msg.content = compressText(msg.content, stats, "openai-tool", toolName, settings);
        continue;
      }
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
            part.text = compressText(part.text, stats, "openai-tool-array", toolName, settings);
          }
        }
        continue;
      }
      continue;
    }

    if (!Array.isArray(msg.content)) continue;

    // Anthropic — content blocks with tool_result entries.
    for (const block of msg.content) {
      if (!isRecord(block) || block.type !== "tool_result") continue;
      if (block.is_error === true) continue; // preserve error traces

      const toolName = typeof block.tool_use_id === "string" ? toolNames.get(block.tool_use_id) : undefined;
      if (typeof block.content === "string") {
        block.content = compressText(block.content, stats, "anthropic-string", toolName, settings);
      } else if (Array.isArray(block.content)) {
        for (const part of block.content) {
          if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
            part.text = compressText(part.text, stats, "anthropic-array", toolName, settings);
          }
        }
      }
    }
  }
}

/** Compress tool_result content in-place. Returns stats, or null when untouched. */
export function compressRequest(body: unknown, settings: TokenProxySettings): CompressStats | null {
  if (!settings.rtk.enabled || !isRecord(body)) return null;

  // OpenAI/Claude "messages" or OpenAI Responses "input".
  const items = Array.isArray(body.messages)
    ? body.messages
    : Array.isArray(body.input)
      ? body.input
      : null;
  if (!items) return null;

  const stats: CompressStats = { bytesBefore: 0, bytesAfter: 0, hits: [] };
  try {
    compressItems(items, stats, settings);
  } catch (error) {
    console.warn("[token-proxy] compressRequest error:", (error as Error)?.message);
    return null;
  }
  return stats;
}
