// Settings for the token-proxy service.
//
// Persisted as JSON at ~/.config/openchamber/extensions/token-proxy.json — the
// same config-file convention magic-context-sidebar uses. The panel sends the
// whole settings object; the apiKey comes back masked and an empty string means
// "keep the stored one".

import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";

import { FILTERS } from "./rtk/constants.js";

export type CavemanLevel = "lite" | "full" | "ultra" | "wenyan-lite" | "wenyan" | "wenyan-ultra";
export type PonytailLevel = "lite" | "full" | "ultra";

export type FilterName = (typeof FILTERS)[keyof typeof FILTERS];

export type TokenProxySettings = {
  proxy: {
    enabled: boolean;
    port: number;
    /** Request header value that disables compression+injection for one call. */
    bypassHeader: string;
  };
  upstream: {
    /** Provider base URL, e.g. https://api.openai.com/v1 — see joinUpstreamUrl. */
    baseUrl: string;
    /** Optional fixed key. With passthroughAuth the client's own header wins. */
    apiKey: string;
    passthroughAuth: boolean;
  };
  rtk: {
    enabled: boolean;
    minCompressSize: number;
    rawCap: number;
    normalizeMinChars: number;
    /** Per-filter toggles; defaults mirror 9router's DISABLED_FILTERS set. */
    filters: Record<string, boolean>;
  };
  caveman: {
    enabled: boolean;
    level: CavemanLevel;
  };
  ponytail: {
    enabled: boolean;
    level: PonytailLevel;
  };
  logging: {
    requests: boolean;
    toolCalls: boolean;
    maxEntries: number;
    persist: boolean;
  };
};

export const DEFAULT_FILTERS: Record<string, boolean> = {
  // Lossy five: off by default, exactly 9router's DISABLED_FILTERS.
  [FILTERS.GIT_LOG]: false,
  [FILTERS.GIT_DIFF]: false,
  [FILTERS.GREP]: false,
  [FILTERS.READ_NUMBERED]: false,
  [FILTERS.SMART_TRUNCATE]: false,
  // Everything else on, matching the upstream pipeline.
  [FILTERS.GIT_STATUS]: true,
  [FILTERS.FIND]: true,
  [FILTERS.DEDUP_LOG]: true,
  [FILTERS.LS]: true,
  [FILTERS.TREE]: true,
  [FILTERS.SEARCH_LIST]: true,
  [FILTERS.BUILD_OUTPUT]: true,
  [FILTERS.PYTEST]: true,
  [FILTERS.GO_TEST]: true,
};

export const DEFAULT_SETTINGS: TokenProxySettings = {
  proxy: {
    enabled: true,
    port: 21778,
    bypassHeader: "X-Token-Proxy",
  },
  upstream: {
    baseUrl: "",
    apiKey: "",
    passthroughAuth: true,
  },
  rtk: {
    enabled: true,
    minCompressSize: 500,
    rawCap: 10 * 1024 * 1024,
    normalizeMinChars: 400,
    filters: { ...DEFAULT_FILTERS },
  },
  caveman: { enabled: false, level: "full" },
  ponytail: { enabled: false, level: "full" },
  logging: {
    requests: true,
    toolCalls: true,
    maxEntries: 500,
    persist: true,
  },
};

const CAVEMAN_LEVELS = new Set(["lite", "full", "ultra", "wenyan-lite", "wenyan", "wenyan-ultra"]);
const PONYTAIL_LEVELS = new Set(["lite", "full", "ultra"]);

export function settingsFilePath(home: string = homedir()): string {
  return join(home, ".config", "openchamber", "extensions", "token-proxy.json");
}

export function dataDir(home: string = homedir()): string {
  return join(home, ".local", "share", "openchamber-token-proxy");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bool(source: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = source[key];
  return typeof value === "boolean" ? value : fallback;
}

function num(source: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const value = source[key];
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function str(source: Record<string, unknown>, key: string, fallback: string): string {
  const value = source[key];
  return typeof value === "string" ? value : fallback;
}

function filtersFrom(source: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = { ...DEFAULT_FILTERS };
  if (!isRecord(source)) return out;
  for (const name of Object.keys(DEFAULT_FILTERS)) {
    if (typeof source[name] === "boolean") out[name] = source[name] as boolean;
  }
  return out;
}

/** Parse arbitrary JSON into valid settings, falling back per-field to defaults. */
export function parseSettings(input: unknown): TokenProxySettings {
  if (!isRecord(input)) return structuredClone(DEFAULT_SETTINGS);
  const d = DEFAULT_SETTINGS;

  const proxy = isRecord(input.proxy) ? input.proxy : {};
  const port = num(proxy, "port", d.proxy.port, 1024, 65535);

  const upstream = isRecord(input.upstream) ? input.upstream : {};

  const rtk = isRecord(input.rtk) ? input.rtk : {};

  const caveman = isRecord(input.caveman) ? input.caveman : {};
  const cavemanLevel = str(caveman, "level", "full");
  const ponytail = isRecord(input.ponytail) ? input.ponytail : {};
  const ponytailLevel = str(ponytail, "level", "full");

  const logging = isRecord(input.logging) ? input.logging : {};

  return {
    proxy: {
      enabled: bool(proxy, "enabled", d.proxy.enabled),
      port,
      bypassHeader: str(proxy, "bypassHeader", d.proxy.bypassHeader) || d.proxy.bypassHeader,
    },
    upstream: {
      baseUrl: str(upstream, "baseUrl", "").trim(),
      apiKey: str(upstream, "apiKey", ""),
      passthroughAuth: bool(upstream, "passthroughAuth", true),
    },
    rtk: {
      enabled: bool(rtk, "enabled", d.rtk.enabled),
      minCompressSize: num(rtk, "minCompressSize", d.rtk.minCompressSize, 0, 10 * 1024 * 1024),
      rawCap: num(rtk, "rawCap", d.rtk.rawCap, 1024, 512 * 1024 * 1024),
      normalizeMinChars: num(rtk, "normalizeMinChars", d.rtk.normalizeMinChars, 0, 1024 * 1024),
      filters: filtersFrom(rtk.filters),
    },
    caveman: {
      enabled: bool(caveman, "enabled", false),
      level: (CAVEMAN_LEVELS.has(cavemanLevel) ? cavemanLevel : "full") as CavemanLevel,
    },
    ponytail: {
      enabled: bool(ponytail, "enabled", false),
      level: (PONYTAIL_LEVELS.has(ponytailLevel) ? ponytailLevel : "full") as PonytailLevel,
    },
    logging: {
      requests: bool(logging, "requests", true),
      toolCalls: bool(logging, "toolCalls", true),
      maxEntries: num(logging, "maxEntries", d.logging.maxEntries, 50, 10000),
      persist: bool(logging, "persist", true),
    },
  };
}

export function loadSettings(home: string = homedir()): TokenProxySettings {
  const file = settingsFilePath(home);
  try {
    if (!existsSync(file)) return structuredClone(DEFAULT_SETTINGS);
    const text = readFileSync(file, "utf8");
    if (!text.trim()) return structuredClone(DEFAULT_SETTINGS);
    return parseSettings(JSON.parse(text));
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

export function saveSettings(settings: TokenProxySettings, home: string = homedir()): void {
  const file = settingsFilePath(home);
  mkdirSync(join(file, ".."), { recursive: true });
  const snapshot = structuredClone(settings);
  writeFileSync(file, `${JSON.stringify(snapshot, null, 2)}\n`);
}

/** Upstream URL for a client request path, tolerating duplicated /v1 prefixes. */
export function joinUpstreamUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  const suffix = path.startsWith("/") ? path : `/${path}`;
  if (/\/v\d+$/.test(base) && /^\/v\d+\//.test(suffix)) {
    return base + suffix.replace(/^\/v\d+/, "");
  }
  return base + suffix;
}
