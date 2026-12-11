// Token Proxy panel — Overview / Requests / Tool Calls / Settings.
//
// All data flows through the extension service via host.serviceRequest; the
// apiKey never leaves the service (maskedSettings shows only hasApiKey).

import { connectHost } from "@openchamber/sdk";
import { applyHostReady, mountButton, mountTabs } from "@openchamber/sdk/ui";

type GuestRequest = { method?: string; path: string; body?: unknown; query?: Record<string, string | number | boolean> };
type ServiceHost = {
  serviceRequest(request: GuestRequest): Promise<{ success: boolean; data?: unknown; error?: string }>;
  onReady(callback: (context: unknown) => void): void;
};

type FilterMap = Record<string, boolean>;

type Settings = {
  proxy: { enabled: boolean; port: number; bypassHeader: string };
  upstream: { baseUrl: string; apiKey: string; passthroughAuth: boolean; hasApiKey?: boolean };
  rtk: { enabled: boolean; minCompressSize: number; rawCap: number; normalizeMinChars: number; filters: FilterMap };
  caveman: { enabled: boolean; level: string };
  ponytail: { enabled: boolean; level: string };
  logging: { requests: boolean; toolCalls: boolean; maxEntries: number; persist: boolean };
};

type Stats = {
  requests: number;
  failures: number;
  bytesIn: number;
  bytesOut: number;
  savedBytes: number;
  responseBytes: number;
  perFilter: Record<string, { hits: number; saved: number }>;
  perTool: Record<string, { calls: number; saved: number }>;
  lastError: string | null;
  savedPct: number;
  proxyRunning: boolean;
};

type RequestRow = {
  ts: string; method: string; path: string; model: string | null; status: number;
  durationMs: number; bytesIn: number; bytesOut: number; savedBytes: number;
  responseBytes: number; filters: string[]; prompts: string[]; toolCalls: number; error: string | null;
};

type ToolCallRow = { ts: string; tool: string | null; shape: string; filter: string; bytesIn: number; bytesOut: number };

const CAVEMAN_LEVELS = ["lite", "full", "ultra", "wenyan-lite", "wenyan", "wenyan-ultra"];
const PONYTAIL_LEVELS = ["lite", "full", "ultra"];

const host = connectHost() as ServiceHost;

const root = document.createElement("main");
root.id = "root";
document.body.append(root);

const header = document.createElement("div");
header.className = "bar";
const statusSpan = document.createElement("span");
statusSpan.className = "muted";
const refreshBtn = mountButton(header, { label: "Refresh", variant: "outline", size: "sm", onClick: () => void load() });
header.append(statusSpan);

const tabsHost = document.createElement("nav");
const content = document.createElement("section");
content.className = "grow";
root.append(header, tabsHost, content);

const tabs = mountTabs(tabsHost, {
  items: [
    { id: "overview", label: "Overview" },
    { id: "requests", label: "Requests" },
    { id: "tool-calls", label: "Tool Calls" },
    { id: "settings", label: "Settings" },
  ],
  activeId: "overview",
  onChange: (id: string) => void show(id),
  trackBackground: true,
});

type View = "overview" | "requests" | "tool-calls" | "settings";
let active: View = "overview";
let settingsCache: Settings | null = null;
let statsCache: Stats | null = null;

async function call<T>(request: GuestRequest): Promise<T> {
  const result = await host.serviceRequest(request);
  if (!result || result.success !== true) {
    throw new Error(result?.error ?? "Service unavailable");
  }
  return result.data as T;
}

function fmtBytes(n: number): string {
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function clear(node: HTMLElement): HTMLElement {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

function setStatus(text: string, tone: "ok" | "bad" | "muted"): void {
  statusSpan.textContent = text;
  statusSpan.className = tone === "muted" ? "muted" : tone;
}

function card(label: string, value: string): HTMLElement {
  const el = document.createElement("div");
  el.className = "card";
  const l = document.createElement("span");
  l.className = "label";
  l.textContent = label;
  const v = document.createElement("span");
  v.className = "value mono";
  v.textContent = value;
  el.append(l, v);
  return el;
}

function section(title: string): HTMLElement {
  const el = document.createElement("div");
  el.className = "section";
  const h = document.createElement("h3");
  h.textContent = title;
  el.append(h);
  return el;
}

function checkbox(label: string, checked: boolean, onChange: (v: boolean) => void): HTMLElement {
  const wrap = document.createElement("label");
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = checked;
  box.addEventListener("change", () => onChange(box.checked));
  wrap.append(box, document.createTextNode(` ${label}`));
  return wrap;
}

function field(label: string, input: HTMLInputElement, hint: string): HTMLElement {
  const row = document.createElement("div");
  row.className = "field";
  const l = document.createElement("label");
  l.textContent = label;
  row.append(l, input);
  if (hint) {
    const h = document.createElement("span");
    h.className = "hint";
    h.textContent = hint;
    row.append(h);
  }
  return row;
}

function textField(value: string, placeholder: string, type: "text" | "password" = "text"): HTMLInputElement {
  const input = document.createElement("input");
  input.type = type;
  input.value = value;
  input.placeholder = placeholder;
  return input;
}

function numberField(value: number): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "number";
  input.value = String(value);
  return input;
}

function selectField(value: string, options: string[]): HTMLSelectElement {
  const select = document.createElement("select");
  for (const option of options) {
    const el = document.createElement("option");
    el.value = option;
    el.textContent = option;
    if (option === value) el.selected = true;
    select.append(el);
  }
  return select;
}

function simpleTable(head: string[], rows: string[][]): HTMLElement {
  const wrap = document.createElement("div");
  wrap.style.overflow = "auto";
  const table = document.createElement("table");
  const thead = document.createElement("thead");
  const trh = document.createElement("tr");
  for (const h of head) {
    const th = document.createElement("th");
    th.textContent = h;
    trh.append(th);
  }
  thead.append(trh);
  const tbody = document.createElement("tbody");
  for (const row of rows) {
    const tr = document.createElement("tr");
    for (const cell of row) {
      const td = document.createElement("td");
      td.textContent = cell;
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(thead, tbody);
  wrap.append(table);
  return wrap;
}

// ---- views ----------------------------------------------------------------

function show(id: string): void {
  active = id as View;
  clear(content);
  if (id === "overview") renderOverview();
  if (id === "requests") void renderRequests();
  if (id === "tool-calls") void renderToolCalls();
  if (id === "settings") void renderSettings();
}

function renderOverview(): void {
  const stats = statsCache;
  if (!stats) {
    content.append(Object.assign(document.createElement("p"), { textContent: "No stats yet." }));
    return;
  }
  const cards = document.createElement("div");
  cards.className = "cards";
  cards.append(
    card("Requests", String(stats.requests)),
    card("Failures", String(stats.failures)),
    card("Tool bytes in", fmtBytes(stats.bytesIn)),
    card("Tool bytes after", fmtBytes(stats.bytesOut)),
    card("Saved", `${fmtBytes(stats.savedBytes)} (${stats.savedPct}%)`),
    card("Response bytes", fmtBytes(stats.responseBytes)),
  );
  content.append(cards);

  const filterRows = Object.entries(stats.perFilter)
    .sort((a, b) => b[1].saved - a[1].saved)
    .map(([name, v]) => [name, String(v.hits), fmtBytes(v.saved)]);
  if (filterRows.length) {
    const sec = section("Filters");
    sec.append(simpleTable(["Filter", "Hits", "Saved"], filterRows));
    content.append(sec);
  }

  const toolRows = Object.entries(stats.perTool)
    .sort((a, b) => b[1].saved - a[1].saved)
    .map(([name, v]) => [name, String(v.calls), fmtBytes(v.saved)]);
  if (toolRows.length) {
    const sec = section("Tools");
    sec.append(simpleTable(["Tool", "Calls", "Saved"], toolRows));
    content.append(sec);
  }

  if (stats.lastError) {
    const err = document.createElement("p");
    err.className = "bad mono";
    err.textContent = `Last error: ${stats.lastError}`;
    content.append(err);
  }
}

async function renderRequests(): Promise<void> {
  const rows = await call<RequestRow[]>({ path: "/rpc/requests", query: { limit: 200 } });
  content.append(
    simpleTable(
      ["Time", "Model", "Status", "In", "Out", "Saved", "Resp", "Filters", "Prompts", "Err"],
      rows.map((r) => [
        r.ts.slice(11, 19),
        r.model ?? "—",
        String(r.status),
        fmtBytes(r.bytesIn),
        fmtBytes(r.bytesOut),
        fmtBytes(r.savedBytes),
        fmtBytes(r.responseBytes),
        r.filters.join(",") || "—",
        r.prompts.join(",") || "—",
        r.error ?? "",
      ]),
    ),
    Object.assign(document.createElement("p"), {
      className: "muted",
      textContent: `${rows.length} recent requests logged.`,
    }),
  );
}

async function renderToolCalls(): Promise<void> {
  const rows = await call<ToolCallRow[]>({ path: "/rpc/tool-calls", query: { limit: 200 } });
  content.append(
    simpleTable(
      ["Time", "Tool", "Shape", "Filter", "In", "Out"],
      rows.map((r) => [
        r.ts.slice(11, 19),
        r.tool ?? "(unknown)",
        r.shape,
        r.filter,
        fmtBytes(r.bytesIn),
        fmtBytes(r.bytesOut),
      ]),
    ),
    Object.assign(document.createElement("p"), { className: "muted", textContent: `${rows.length} recent tool calls logged.` }),
  );
}

async function renderSettings(): Promise<void> {
  const s = settingsCache;
  if (!s) return;
  const draft: Settings = structuredClone(s);
  const page = document.createElement("div");
  page.style.display = "flex";
  page.style.flexDirection = "column";
  page.style.gap = "0.75rem";

  // Proxy
  const proxySec = section("Proxy");
  const portInput = numberField(draft.proxy.port);
  proxySec.append(
    field("Enabled", checkbox("", draft.proxy.enabled, (v) => (draft.proxy.enabled = v)) as unknown as HTMLElement, "Fixed listener OpenCode points at (http://127.0.0.1:PORT/v1)"),
    field("Port", portInput, `Request header \`${draft.proxy.bypassHeader}: off\` bypasses compression for one call`),
  );
  page.append(proxySec);

  // Upstream
  const upSec = section("Upstream");
  const baseUrlInput = textField(draft.upstream.baseUrl, "https://api.openai.com/v1");
  const apiKeyInput = textField("", s.upstream.hasApiKey ? "(stored — leave blank to keep)" : "", "sk-…", "password");
  upSec.append(
    field("Base URL", baseUrlInput, "Real provider endpoint; /v1 duplication handled"),
    field("API key", apiKeyInput, s.upstream.hasApiKey ? "A key is stored" : "Optional when passthrough auth is on"),
    field(
      "Passthrough client auth",
      checkbox("", draft.upstream.passthroughAuth, (v) => (draft.upstream.passthroughAuth = v)) as unknown as HTMLElement,
      "Forward the client's Authorization header to the upstream",
    ),
  );
  const testBtn = mountButton(upSec, {
    label: "Test upstream",
    variant: "outline",
    size: "sm",
    onClick: () => {
      void (async () => {
        draft.upstream.baseUrl = baseUrlInput.value.trim();
        await call({ method: "PUT", path: "/rpc/settings", body: draft });
        const result = await call<{ reachable: boolean; status: number; message?: string }>({ method: "POST", path: "/rpc/test-upstream" });
        setStatus(result.reachable ? `Upstream reachable (HTTP ${result.status})` : `Upstream unreachable: ${result.message ?? `HTTP ${result.status}`}`, result.reachable ? "ok" : "bad");
      })();
    },
  });
  void testBtn;
  page.append(upSec);

  // RTK compression
  const rtkSec = section("RTK compression");
  const minInput = numberField(draft.rtk.minCompressSize);
  const capInput = numberField(draft.rtk.rawCap);
  rtkSec.append(
    field("Enabled", checkbox("", draft.rtk.enabled, (v) => (draft.rtk.enabled = v)) as unknown as HTMLElement, "Compress tool_result content in every request"),
    field("Min compress size (chars)", minInput, "Smaller tool results pass through untouched"),
    field("Raw cap (chars)", capInput, "Larger tool results pass through untouched"),
  );
  const filtersWrap = document.createElement("div");
  filtersWrap.className = "filters";
  for (const name of Object.keys(draft.rtk.filters)) {
    filtersWrap.append(checkbox(name, draft.rtk.filters[name], (v) => (draft.rtk.filters[name] = v)));
  }
  rtkSec.append(filtersWrap);
  page.append(rtkSec);

  // Caveman
  const cavSec = section("Caveman");
  const cavLevel = selectField(draft.caveman.level, CAVEMAN_LEVELS);
  cavLevel.addEventListener("change", () => (draft.caveman.level = cavLevel.value));
  cavSec.append(
    field(
      "Enabled",
      checkbox("", draft.caveman.enabled, (v) => (draft.caveman.enabled = v)) as unknown as HTMLElement,
      "Default off — the local OpenCode caveman plugin already injects every turn",
    ),
    field("Level", cavLevel as unknown as HTMLElement, ""),
  );
  page.append(cavSec);

  // Ponytail
  const ponySec = section("Ponytail");
  const ponyLevel = selectField(draft.ponytail.level, PONYTAIL_LEVELS);
  ponyLevel.addEventListener("change", () => (draft.ponytail.level = ponyLevel.value));
  ponySec.append(
    field(
      "Enabled",
      checkbox("", draft.ponytail.enabled, (v) => (draft.ponytail.enabled = v)) as unknown as HTMLElement,
      "Default off — the local OpenCode ponytail plugin already injects every turn",
    ),
    field("Level", ponyLevel as unknown as HTMLElement, ""),
  );
  page.append(ponySec);

  // Logging
  const logSec = section("Logging");
  const maxInput = numberField(draft.logging.maxEntries);
  logSec.append(
    field("Log requests", checkbox("", draft.logging.requests, (v) => (draft.logging.requests = v)) as unknown as HTMLElement, ""),
    field("Log tool calls", checkbox("", draft.logging.toolCalls, (v) => (draft.logging.toolCalls = v)) as unknown as HTMLElement, ""),
    field("Ring buffer size", maxInput, "Entries kept in memory + JSONL tail"),
    field("Persist to disk", checkbox("", draft.logging.persist, (v) => (draft.logging.persist = v)) as unknown as HTMLElement, "~/.local/share/openchamber-token-proxy"),
  );
  page.append(logSec);

  // Save
  const actions = document.createElement("div");
  actions.className = "bar";
  mountButton(actions, {
    label: "Save settings",
    variant: "primary",
    size: "sm",
    onClick: () => {
      void (async () => {
        draft.proxy.port = Number(portInput.value) || draft.proxy.port;
        draft.rtk.minCompressSize = Number(minInput.value) || 0;
        draft.rtk.rawCap = Number(capInput.value) || draft.rtk.rawCap;
        draft.logging.maxEntries = Number(maxInput.value) || draft.logging.maxEntries;
        draft.upstream.baseUrl = baseUrlInput.value.trim();
        draft.upstream.apiKey = apiKeyInput.value.trim();
        const next = await call<Settings>({ method: "PUT", path: "/rpc/settings", body: draft });
        settingsCache = next;
        setStatus("Settings saved", "ok");
        void load();
      })();
    },
  });
  mountButton(actions, {
    label: "Reset stats",
    variant: "outline",
    size: "sm",
    onClick: () => {
      void (async () => {
        await call({ method: "POST", path: "/rpc/reset-stats" });
        setStatus("Stats cleared", "ok");
        void load();
      })();
    },
  });
  page.append(actions);

  content.append(page);
}

// ---- boot -----------------------------------------------------------------

async function load(): Promise<void> {
  try {
    const [health, stats] = await Promise.all([
      call<{ ok: boolean; proxyRunning: boolean; proxyPort: number }>({ path: "/rpc/health" }),
      call<Stats>({ path: "/rpc/stats" }),
    ]);
    statsCache = stats;
    const proxyState = health.proxyRunning ? `proxy on :${health.proxyPort}` : "proxy off";
    setStatus(`${proxyState} — ${stats.requests} requests, ${stats.savedPct}% saved`, "ok");
    if (active === "overview") show("overview");
  } catch (error) {
    setStatus((error as Error).message, "bad");
  }
}

host.onReady((context) => {
  applyHostReady(context, document.documentElement);
  void (async () => {
    try {
      settingsCache = await call<Settings>({ path: "/rpc/settings" });
    } catch (error) {
      setStatus((error as Error).message, "bad");
    }
    show("overview");
    void load();
  })();
});
