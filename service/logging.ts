// Stats aggregation, ring-buffer logs, and JSONL persistence.
//
// Aggregates live in memory and are snapshotted to stats.json on every
// recorded request; the full history appends to requests.jsonl and
// tool-calls.jsonl. All writes go to ~/.local/share/openchamber-token-proxy.

import { existsSync, mkdirSync, appendFileSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

import type { CompressStats } from "./compress.js";
import { dataDir, type TokenProxySettings } from "./settings.js";

export type RequestEntry = {
  ts: string;
  method: string;
  path: string;
  model: string | null;
  status: number;
  durationMs: number;
  bytesIn: number;
  bytesOut: number;
  savedBytes: number;
  responseBytes: number;
  filters: string[];
  prompts: string[];
  toolCalls: number;
  error: string | null;
};

export type ToolCallEntry = {
  ts: string;
  tool: string | null;
  shape: string;
  filter: string;
  bytesIn: number;
  bytesOut: number;
};

export type Aggregates = {
  requests: number;
  failures: number;
  bytesIn: number;
  bytesOut: number;
  savedBytes: number;
  responseBytes: number;
  perFilter: Record<string, { hits: number; saved: number }>;
  perTool: Record<string, { calls: number; saved: number }>;
  lastError: string | null;
};

export type Logger = {
  recordRequest(entry: RequestEntry): void;
  recordCompression(stats: CompressStats): void;
  requestLog(): RequestEntry[];
  toolCallLog(): ToolCallEntry[];
  aggregates(): Aggregates;
  reset(): void;
};

const EMPTY_STATS: Aggregates = {
  requests: 0,
  failures: 0,
  bytesIn: 0,
  bytesOut: 0,
  savedBytes: 0,
  responseBytes: 0,
  perFilter: {},
  perTool: {},
  lastError: null,
};

export function createLogger(settings: () => TokenProxySettings, home: string = homedir()): Logger {
  let stats: Aggregates = structuredClone(EMPTY_STATS);
  let requests: RequestEntry[] = [];
  let toolCalls: ToolCallEntry[] = [];

  const dir = dataDir(home);
  const statsFile = join(dir, "stats.json");
  const requestsFile = join(dir, "requests.jsonl");
  const toolCallsFile = join(dir, "tool-calls.jsonl");

  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // persistence becomes best-effort when the dir cannot be made
  }

  // Reload the snapshot + recent rings so a service restart keeps totals.
  try {
    if (existsSync(statsFile)) {
      const parsed = JSON.parse(readFileSync(statsFile, "utf8")) as Aggregates;
      if (parsed && typeof parsed.requests === "number") stats = { ...EMPTY_STATS, ...parsed };
    }
  } catch {
    // corrupt snapshot → fresh counters
  }

  function snapshot(): void {
    const current = settings();
    if (!current.logging.persist) return;
    try {
      writeFileSync(statsFile, `${JSON.stringify(stats)}\n`);
    } catch {
      // best-effort
    }
  }

  function appendLine(file: string, value: unknown): void {
    const current = settings();
    if (!current.logging.persist) return;
    try {
      appendFileSync(file, `${JSON.stringify(value)}\n`);
    } catch {
      // best-effort
    }
  }

  function trim(): void {
    const max = settings().logging.maxEntries;
    if (requests.length > max) requests = requests.slice(-max);
    if (toolCalls.length > max) toolCalls = toolCalls.slice(-max);
  }

  return {
    recordRequest(entry: RequestEntry): void {
      const current = settings();
      if (current.logging.requests) {
        requests.push(entry);
        appendLine(requestsFile, entry);
      }
      stats.requests += 1;
      stats.bytesIn += entry.bytesIn;
      stats.bytesOut += entry.bytesOut;
      stats.savedBytes += entry.savedBytes;
      stats.responseBytes += entry.responseBytes;
      if (entry.status >= 400 || entry.error) {
        stats.failures += 1;
        stats.lastError = entry.error ?? `HTTP ${entry.status} on ${entry.path}`;
      }
      trim();
      snapshot();
    },

    recordCompression(compress: CompressStats): void {
      const current = settings();
      for (const hit of compress.hits) {
        const saved = hit.bytesIn - hit.bytesOut;
        const filter = stats.perFilter[hit.filter] ?? { hits: 0, saved: 0 };
        filter.hits += 1;
        filter.saved += saved;
        stats.perFilter[hit.filter] = filter;

        const key = hit.tool ?? "(unknown)";
        const tool = stats.perTool[key] ?? { calls: 0, saved: 0 };
        tool.calls += 1;
        tool.saved += saved;
        stats.perTool[key] = tool;

        if (current.logging.toolCalls) {
          const entry: ToolCallEntry = {
            ts: new Date().toISOString(),
            tool: hit.tool,
            shape: hit.shape,
            filter: hit.filter,
            bytesIn: hit.bytesIn,
            bytesOut: hit.bytesOut,
          };
          toolCalls.push(entry);
          appendLine(toolCallsFile, entry);
        }
      }
      trim();
    },

    requestLog(): RequestEntry[] {
      return requests.slice().reverse();
    },

    toolCallLog(): ToolCallEntry[] {
      return toolCalls.slice().reverse();
    },

    aggregates(): Aggregates {
      return structuredClone(stats);
    },

    reset(): void {
      stats = structuredClone(EMPTY_STATS);
      requests = [];
      toolCalls = [];
      snapshot();
    },
  };
}
