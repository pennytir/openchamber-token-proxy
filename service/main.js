// service/main.ts
import { homedir as homedir3 } from "node:os";

// service/proxy.ts
import { createServer } from "node:http";
import { Readable } from "node:stream";

// service/rtk/constants.js
var RAW_CAP = 10 * 1024 * 1024;
var DETECT_WINDOW = 1024;
var GIT_DIFF_HUNK_MAX_LINES = 100;
var GIT_LOG_MAX_LINES = 200;
var GREP_PER_FILE_MAX = 10;
var FIND_PER_DIR_MAX = 10;
var FIND_TOTAL_DIR_MAX = 20;
var LS_EXT_SUMMARY_TOP = 5;
var LS_NOISE_DIRS = [
  "node_modules",
  ".git",
  "target",
  "__pycache__",
  ".next",
  "dist",
  "build",
  ".cache",
  ".turbo",
  ".vercel",
  ".pytest_cache",
  ".mypy_cache",
  ".tox",
  ".venv",
  "venv",
  "env",
  "coverage",
  ".nyc_output",
  ".DS_Store",
  "Thumbs.db",
  ".idea",
  ".vscode",
  ".vs",
  "*.egg-info",
  ".eggs"
];
var SEARCH_LIST_PER_DIR_MAX = 10;
var SEARCH_LIST_TOTAL_DIR_MAX = 20;
var SMART_TRUNCATE_HEAD = 120;
var SMART_TRUNCATE_TAIL = 60;
var SMART_TRUNCATE_MIN_LINES = 250;
var READ_NUMBERED_MIN_HIT_RATIO = 0.7;
var FILTERS = {
  GIT_DIFF: "git-diff",
  GIT_STATUS: "git-status",
  GIT_LOG: "git-log",
  GREP: "grep",
  FIND: "find",
  LS: "ls",
  TREE: "tree",
  DEDUP_LOG: "dedup-log",
  SMART_TRUNCATE: "smart-truncate",
  READ_NUMBERED: "read-numbered",
  SEARCH_LIST: "search-list",
  BUILD_OUTPUT: "build-output",
  PYTEST: "pytest",
  GO_TEST: "go-test"
};
var DISABLED_FILTERS = new Set([
  FILTERS.GIT_LOG,
  FILTERS.GIT_DIFF,
  FILTERS.GREP,
  FILTERS.READ_NUMBERED,
  FILTERS.SMART_TRUNCATE
]);

// service/rtk/filters/gitDiff.js
function gitDiff(diff, maxLines = 500) {
  const result = [];
  let currentFile = "";
  let added = 0;
  let removed = 0;
  let inHunk = false;
  let hunkShown = 0;
  let hunkSkipped = 0;
  let wasTruncated = false;
  const maxHunkLines = GIT_DIFF_HUNK_MAX_LINES;
  const lines = diff.split(`
`);
  outer:
    for (const line of lines) {
      if (line.startsWith("diff --git")) {
        if (hunkSkipped > 0) {
          result.push(`  ... (${hunkSkipped} lines truncated)`);
          wasTruncated = true;
          hunkSkipped = 0;
        }
        if (currentFile && (added > 0 || removed > 0)) {
          result.push(`  +${added} -${removed}`);
        }
        const parts = line.split(" b/");
        currentFile = parts.length > 1 ? parts.slice(1).join(" b/") : "unknown";
        result.push(`
${currentFile}`);
        added = 0;
        removed = 0;
        inHunk = false;
        hunkShown = 0;
      } else if (line.startsWith("@@")) {
        if (hunkSkipped > 0) {
          result.push(`  ... (${hunkSkipped} lines truncated)`);
          wasTruncated = true;
          hunkSkipped = 0;
        }
        inHunk = true;
        hunkShown = 0;
        result.push(`  ${line}`);
      } else if (inHunk) {
        if (line.startsWith("+") && !line.startsWith("+++")) {
          added += 1;
          if (hunkShown < maxHunkLines) {
            result.push(`  ${line}`);
            hunkShown += 1;
          } else {
            hunkSkipped += 1;
          }
        } else if (line.startsWith("-") && !line.startsWith("---")) {
          removed += 1;
          if (hunkShown < maxHunkLines) {
            result.push(`  ${line}`);
            hunkShown += 1;
          } else {
            hunkSkipped += 1;
          }
        } else if (hunkShown < maxHunkLines && !line.startsWith("\\")) {
          if (hunkShown > 0) {
            result.push(`  ${line}`);
            hunkShown += 1;
          }
        }
      }
      if (result.length >= maxLines) {
        result.push(`
... (more changes truncated)`);
        wasTruncated = true;
        break outer;
      }
    }
  if (hunkSkipped > 0) {
    result.push(`  ... (${hunkSkipped} lines truncated)`);
    wasTruncated = true;
  }
  if (currentFile && (added > 0 || removed > 0)) {
    result.push(`  +${added} -${removed}`);
  }
  if (wasTruncated) {
    result.push("[full diff: rtk git diff --no-compact]");
  }
  return result.join(`
`);
}
gitDiff.filterName = "git-diff";

// service/rtk/filters/gitStatus.js
function gitStatus(input) {
  const lines = input.split(`
`);
  if (lines.length === 0 || lines.length === 1 && !lines[0].trim()) {
    return "Clean working tree";
  }
  let branch = "";
  const stagedFiles = [];
  const modifiedFiles = [];
  const untrackedFiles = [];
  const conflictFiles = [];
  let staged = 0;
  let modified = 0;
  let untracked = 0;
  let conflicts = 0;
  let inUntrackedSection = false;
  for (const raw of lines) {
    if (!raw.trim()) {
      inUntrackedSection = false;
      continue;
    }
    const longBranch = raw.match(/^On branch (\S+)/);
    if (longBranch) {
      branch = longBranch[1];
      continue;
    }
    if (raw.startsWith("##")) {
      branch = raw.replace(/^##\s*/, "");
      continue;
    }
    if (/^Untracked files:/.test(raw)) {
      inUntrackedSection = true;
      continue;
    }
    if (inUntrackedSection) {
      const path = raw.trim();
      if (!path.startsWith("(")) {
        untracked++;
        untrackedFiles.push(path);
      }
      continue;
    }
    if (raw.length >= 3 && /^[ MADRCU?!][ MADRCU?!] /.test(raw)) {
      const x = raw[0];
      const y = raw[1];
      const file = raw.slice(3);
      if (raw.slice(0, 2) === "??") {
        untracked++;
        untrackedFiles.push(file);
        continue;
      }
      if ("MADRC".includes(x)) {
        staged++;
        stagedFiles.push(file);
      } else if (x === "U") {
        conflicts++;
        conflictFiles.push(file);
      }
      if (y === "M" || y === "D") {
        modified++;
        modifiedFiles.push(file);
      }
      continue;
    }
    const longMatch = raw.match(/^\s*(modified|new file|deleted|renamed|both modified):\s+(.+)$/);
    if (longMatch) {
      const kind = longMatch[1];
      const path = longMatch[2].trim();
      if (kind === "both modified") {
        conflicts++;
        conflictFiles.push(path);
      } else if (kind === "modified" || kind === "deleted") {
        modified++;
        modifiedFiles.push(path);
      } else if (kind === "new file" || kind === "renamed") {
        staged++;
        stagedFiles.push(path);
      }
      continue;
    }
  }
  const hasCleanMarker = /nothing to commit/i.test(input);
  if (staged === 0 && modified === 0 && untracked === 0 && conflicts === 0 && !branch && !hasCleanMarker) {
    return input;
  }
  let out = "";
  if (branch)
    out += `* ${branch}
`;
  if (staged > 0) {
    out += `+ Staged: ${staged} files
`;
    for (const f of stagedFiles)
      out += `   ${f}
`;
  }
  if (modified > 0) {
    out += `~ Modified: ${modified} files
`;
    for (const f of modifiedFiles)
      out += `   ${f}
`;
  }
  if (untracked > 0) {
    out += `? Untracked: ${untracked} files
`;
    for (const f of untrackedFiles)
      out += `   ${f}
`;
  }
  if (conflicts > 0) {
    out += `conflicts: ${conflicts} files
`;
    for (const f of conflictFiles)
      out += `   ${f}
`;
  }
  if (staged === 0 && modified === 0 && untracked === 0 && conflicts === 0) {
    out += `clean — nothing to commit
`;
  }
  return out.replace(/\n+$/, "");
}
gitStatus.filterName = "git-status";

// service/rtk/filters/gitLog.js
function gitLog(text, maxLines = GIT_LOG_MAX_LINES) {
  if (!text)
    return "";
  const input = String(text);
  const lines = input.split(`
`);
  const out = [];
  let skipped = 0;
  let inCommit = false;
  let subjectSeen = false;
  function pushLine(l) {
    if (out.length < maxLines) {
      out.push(l);
      return true;
    }
    skipped++;
    return false;
  }
  for (let i = 0;i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trimEnd();
    const trimmed = line.trim();
    if (/^commit [0-9a-f]{7,40}$/i.test(trimmed) || /^[*|/\\ ]+commit [0-9a-f]{7,40}/i.test(trimmed)) {
      inCommit = true;
      subjectSeen = false;
      pushLine(line);
      continue;
    }
    if (inCommit) {
      if (/^[*|/\\ ]*(Author|Date):/i.test(trimmed)) {
        pushLine(trimmed);
        continue;
      }
      if (trimmed === "")
        continue;
      if (!subjectSeen && /^[*|/\\ ]*    \S/.test(line)) {
        pushLine("  Subject: " + trimmed);
        subjectSeen = true;
        continue;
      }
      if (/^\d+ file\w* changed/.test(trimmed)) {
        pushLine("  " + trimmed);
        continue;
      }
      if (/^diff --git /.test(trimmed)) {
        pushLine("  ... diff body omitted");
        continue;
      }
      continue;
    }
    const graphMatch = trimmed.match(/^[*|/\\ ]+([0-9a-f]{7,40}\s+.+)/i);
    if (graphMatch) {
      pushLine(graphMatch[1]);
      continue;
    }
    if (/^[0-9a-f]{7,40}\s+/.test(trimmed)) {
      pushLine(trimmed);
      continue;
    }
    if (/^[*|/\\ ]+$/.test(trimmed) && /[*|/\\]/.test(trimmed)) {
      continue;
    }
    pushLine(trimmed);
  }
  if (skipped > 0)
    out.push(`... (${skipped} more lines)`);
  const result = out.join(`
`);
  if (!result && input)
    return input;
  if (result.length > input.length)
    return input;
  return result;
}
gitLog.filterName = "git-log";

// service/rtk/filters/buildOutput.js
var DEPRECATION_KEEP = 3;
var NPM_WARN_KEEP = 5;
var PROGRESS_KINDS = [
  { re: /^Compiling\s+\S+/i, summary: (n) => `Compiled ${n} packages` },
  { re: /^(Downloading|Downloaded)\s+\S+|^Fetching\s+/i, summary: (n) => `Downloaded ${n} packages` },
  { re: /^(Collecting\s+\S+|Using cached\s+\S+|Requirement already satisfied:)/i, summary: (n) => `Resolved ${n} pip requirement lines` }
];
function progressKind(trimmed) {
  return PROGRESS_KINDS.find((kind) => kind.re.test(trimmed)) || null;
}
function buildOutput(input) {
  const lines = input.split(`
`);
  const out = [];
  let runKind = null;
  let runLines = [];
  const flushRun = () => {
    if (!runKind)
      return;
    if (runLines.length > 1)
      out.push(runKind.summary(runLines.length));
    else
      out.push(...runLines);
    runKind = null;
    runLines = [];
  };
  let deprecations = 0;
  let deprecationSlot = -1;
  let npmWarnings = 0;
  let npmWarnSlot = -1;
  let prevBlank = false;
  for (const line of lines) {
    const trimmed = line.trim();
    const kind = trimmed ? progressKind(trimmed) : null;
    if (kind) {
      if (runKind !== kind)
        flushRun();
      runKind = kind;
      runLines.push(line);
      prevBlank = false;
      continue;
    }
    flushRun();
    if (!trimmed) {
      if (!prevBlank)
        out.push(line);
      prevBlank = true;
      continue;
    }
    prevBlank = false;
    if (/^npm warn deprecated/i.test(trimmed)) {
      deprecations++;
      if (deprecations <= DEPRECATION_KEEP)
        out.push(line);
      else if (deprecationSlot === -1)
        deprecationSlot = out.push(null) - 1;
      continue;
    }
    if (/^(npm|yarn) warn/i.test(trimmed)) {
      npmWarnings++;
      if (npmWarnings <= NPM_WARN_KEEP)
        out.push(line);
      else if (npmWarnSlot === -1)
        npmWarnSlot = out.push(null) - 1;
      continue;
    }
    out.push(line);
  }
  flushRun();
  if (deprecationSlot !== -1) {
    out[deprecationSlot] = `... +${deprecations - DEPRECATION_KEEP} more deprecated packages`;
  }
  if (npmWarnSlot !== -1) {
    out[npmWarnSlot] = `... +${npmWarnings - NPM_WARN_KEEP} more warnings`;
  }
  const result = out.join(`
`).replace(/\n+$/, "");
  return result || input;
}
buildOutput.filterName = "build-output";

// service/rtk/filters/grep.js
function grep(input) {
  const byFile = new Map;
  let total = 0;
  for (const line of input.split(`
`)) {
    const first = line.indexOf(":");
    if (first === -1)
      continue;
    const second = line.indexOf(":", first + 1);
    if (second === -1)
      continue;
    const file = line.slice(0, first);
    const lineNumStr = line.slice(first + 1, second);
    const content = line.slice(second + 1);
    if (!/^\d+$/.test(lineNumStr))
      continue;
    total++;
    if (!byFile.has(file))
      byFile.set(file, []);
    byFile.get(file).push([lineNumStr, content]);
  }
  if (total === 0)
    return input;
  const files = Array.from(byFile.keys()).sort();
  let out = `${total} matches in ${files.length}F:

`;
  for (const file of files) {
    const matches = byFile.get(file);
    out += `[file] ${file} (${matches.length}):
`;
    const show = matches.slice(0, GREP_PER_FILE_MAX);
    for (const [lineNum, content] of show) {
      out += `  ${lineNum.padStart(4)}: ${content.trim()}
`;
    }
    if (matches.length > GREP_PER_FILE_MAX) {
      out += `  +${matches.length - GREP_PER_FILE_MAX}
`;
    }
    out += `
`;
  }
  return out;
}
grep.filterName = "grep";

// service/rtk/filters/find.js
function find(input) {
  const lines = input.split(`
`).filter((l) => l.trim());
  if (lines.length === 0)
    return input;
  const byDir = new Map;
  for (const path of lines) {
    const lastSep = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    let dir;
    let basename;
    if (lastSep === -1) {
      dir = ".";
      basename = path;
    } else {
      dir = path.slice(0, lastSep) || "/";
      basename = path.slice(lastSep + 1);
    }
    if (!byDir.has(dir))
      byDir.set(dir, []);
    byDir.get(dir).push(basename);
  }
  const dirs = Array.from(byDir.keys()).sort();
  let out = `${lines.length} files in ${dirs.length} dirs:

`;
  const showDirs = dirs.slice(0, FIND_TOTAL_DIR_MAX);
  for (const dir of showDirs) {
    const files = byDir.get(dir);
    const dirLabel = dir.replace(/\\/g, "/");
    out += `${dirLabel}/  (${files.length})
`;
    const showFiles = files.slice(0, FIND_PER_DIR_MAX);
    for (const f of showFiles)
      out += `  ${f}
`;
    if (files.length > FIND_PER_DIR_MAX) {
      out += `  +${files.length - FIND_PER_DIR_MAX}
`;
    }
  }
  if (dirs.length > FIND_TOTAL_DIR_MAX) {
    out += `
+${dirs.length - FIND_TOTAL_DIR_MAX} more dirs
`;
  }
  return out;
}
find.filterName = "find";

// service/rtk/filters/dedupLog.js
function dedupLog(input) {
  const lines = input.split(`
`);
  const out = [];
  let prev = null;
  let runCount = 0;
  let blankStreak = 0;
  const flushRun = () => {
    if (prev !== null && runCount > 1) {
      out.push(`  ... (${runCount - 1} duplicate lines)`);
    }
  };
  for (const line of lines) {
    if (line.trim() === "") {
      if (blankStreak < 1)
        out.push(line);
      blankStreak += 1;
      flushRun();
      prev = null;
      runCount = 0;
      continue;
    }
    blankStreak = 0;
    if (line === prev) {
      runCount += 1;
      continue;
    }
    flushRun();
    out.push(line);
    prev = line;
    runCount = 1;
  }
  flushRun();
  return out.join(`
`);
}
dedupLog.filterName = "dedup-log";

// service/rtk/filters/ls.js
var LS_DATE_RE = /\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+(\d{4}|\d{2}:\d{2})\s+/;
function humanSize(bytes) {
  if (bytes >= 1048576)
    return `${(bytes / 1048576).toFixed(1)}M`;
  if (bytes >= 1024)
    return `${(bytes / 1024).toFixed(1)}K`;
  return `${bytes}B`;
}
function parseLsLine(line) {
  const m = LS_DATE_RE.exec(line);
  if (!m)
    return null;
  const name = line.slice(m.index + m[0].length);
  const beforeDate = line.slice(0, m.index);
  const beforeParts = beforeDate.split(/\s+/).filter(Boolean);
  if (beforeParts.length < 4)
    return null;
  const perms = beforeParts[0];
  const fileType = perms.charAt(0);
  let size = 0;
  for (let i = beforeParts.length - 1;i >= 0; i--) {
    const n = Number(beforeParts[i]);
    if (Number.isInteger(n) && String(n) === beforeParts[i]) {
      size = n;
      break;
    }
  }
  return { fileType, size, name };
}
function ls(input) {
  const dirs = [];
  const files = [];
  const byExt = new Map;
  for (const line of input.split(`
`)) {
    if (line.startsWith("total ") || line.length === 0)
      continue;
    const parsed = parseLsLine(line);
    if (!parsed)
      continue;
    if (parsed.name === "." || parsed.name === "..")
      continue;
    if (LS_NOISE_DIRS.includes(parsed.name)) {
      dirs.push(parsed.name);
      continue;
    }
    if (parsed.fileType === "d") {
      dirs.push(parsed.name);
    } else if (parsed.fileType === "-" || parsed.fileType === "l") {
      const dot = parsed.name.lastIndexOf(".");
      const ext = dot > 0 ? parsed.name.slice(dot) : "no ext";
      byExt.set(ext, (byExt.get(ext) || 0) + 1);
      files.push([parsed.name, humanSize(parsed.size)]);
    }
  }
  if (dirs.length === 0 && files.length === 0)
    return input;
  let out = "";
  for (const d of dirs)
    out += `${d}/
`;
  for (const [name, size] of files)
    out += `${name}  ${size}
`;
  let summary = `
Summary: ${files.length} files, ${dirs.length} dirs`;
  if (byExt.size > 0) {
    const ext = Array.from(byExt.entries()).sort((a, b) => b[1] - a[1]);
    const parts = ext.slice(0, LS_EXT_SUMMARY_TOP).map(([e, c]) => `${c} ${e}`);
    summary += ` (${parts.join(", ")}`;
    if (ext.length > LS_EXT_SUMMARY_TOP) {
      summary += `, +${ext.length - LS_EXT_SUMMARY_TOP} more`;
    }
    summary += ")";
  }
  return out + summary;
}
ls.filterName = "ls";

// service/rtk/filters/tree.js
function tree(input) {
  const lines = input.split(`
`);
  if (lines.length === 0)
    return input;
  const filtered = [];
  for (const line of lines) {
    if (line.includes("director") && line.includes("file"))
      continue;
    if (line.trim() === "" && filtered.length === 0)
      continue;
    filtered.push(line);
  }
  while (filtered.length > 0 && filtered[filtered.length - 1].trim() === "") {
    filtered.pop();
  }
  return filtered.join(`
`);
}
tree.filterName = "tree";

// service/rtk/filters/smartTruncate.js
function smartTruncate(input) {
  const lines = input.split(`
`);
  if (lines.length < SMART_TRUNCATE_MIN_LINES)
    return input;
  const head = lines.slice(0, SMART_TRUNCATE_HEAD);
  const tail = lines.slice(lines.length - SMART_TRUNCATE_TAIL);
  const cut = lines.length - head.length - tail.length;
  return [...head, `... +${cut} lines truncated`, ...tail].join(`
`);
}
smartTruncate.filterName = "smart-truncate";

// service/rtk/filters/readNumbered.js
var LINE_RE = /^\s*\d+\|/;
function readNumbered(input) {
  const lines = input.split(`
`);
  if (lines.length < SMART_TRUNCATE_MIN_LINES)
    return input;
  const head = lines.slice(0, SMART_TRUNCATE_HEAD);
  const tail = lines.slice(lines.length - SMART_TRUNCATE_TAIL);
  const cut = lines.length - head.length - tail.length;
  return [
    ...head,
    `... +${cut} lines truncated (file continues)`,
    ...tail
  ].join(`
`);
}
readNumbered.filterName = "read-numbered";
var READ_NUMBERED_LINE_RE = LINE_RE;

// service/rtk/filters/searchList.js
var HEADER_RE = /^Result of search in '[^']*' \(total (\d+) files?\):/;
function searchList(input) {
  const lines = input.split(`
`);
  if (lines.length === 0)
    return input;
  const header = lines[0] || "";
  const rest = lines.slice(1);
  const paths = [];
  for (const raw of rest) {
    const t = raw.trim();
    if (!t.startsWith("- "))
      continue;
    paths.push(t.slice(2));
  }
  if (paths.length === 0)
    return input;
  const byDir = new Map;
  for (const p of paths) {
    const slash = p.lastIndexOf("/");
    const dir = slash === -1 ? "." : p.slice(0, slash) || "/";
    const name = slash === -1 ? p : p.slice(slash + 1);
    if (!byDir.has(dir))
      byDir.set(dir, []);
    byDir.get(dir).push(name);
  }
  const dirs = Array.from(byDir.keys()).sort();
  let out = `${header}
${paths.length} files in ${dirs.length} dirs:

`;
  for (const dir of dirs.slice(0, SEARCH_LIST_TOTAL_DIR_MAX)) {
    const names = byDir.get(dir);
    out += `${dir}/ (${names.length}):
`;
    for (const n of names.slice(0, SEARCH_LIST_PER_DIR_MAX))
      out += `  ${n}
`;
    if (names.length > SEARCH_LIST_PER_DIR_MAX) {
      out += `  +${names.length - SEARCH_LIST_PER_DIR_MAX}
`;
    }
    out += `
`;
  }
  if (dirs.length > SEARCH_LIST_TOTAL_DIR_MAX) {
    out += `+${dirs.length - SEARCH_LIST_TOTAL_DIR_MAX} more dirs
`;
  }
  return out.replace(/\n+$/, "");
}
searchList.filterName = "search-list";
var SEARCH_LIST_HEADER_RE = HEADER_RE;

// service/rtk/filters/pytest.js
var RE_ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
var RE_FAILURE_HEADER = /^=+ (FAILURES|ERRORS) =+$/;
function pytest(input) {
  const text = input.includes("\x1B") ? input.replace(RE_ANSI_CSI, "") : input;
  const lines = text.split(`
`);
  const start = lines.findIndex((line) => RE_FAILURE_HEADER.test(line.trim()));
  if (start === -1)
    return text;
  return lines.slice(start).join(`
`).replace(/\n+$/, "");
}
pytest.filterName = "pytest";

// service/rtk/filters/goTest.js
var TEST_ACTIONS = new Set(["run", "pause", "cont", "pass", "bench", "fail", "output", "skip", "start", "build-output", "build-fail"]);
function parseEvent(line) {
  const trimmed = line.trim().replace(/^﻿/, "");
  if (!trimmed.startsWith("{"))
    return null;
  try {
    const event = JSON.parse(trimmed);
    if (!event || typeof event !== "object" || typeof event.Action !== "string")
      return null;
    return event;
  } catch {
    return null;
  }
}
function isGoTestJson(text) {
  for (const raw of text.split(`
`)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("go: downloading "))
      continue;
    const event = parseEvent(trimmed);
    if (!event || !TEST_ACTIONS.has(event.Action))
      return false;
    if (event.Package || event.Test || event.Output !== undefined || event.Elapsed !== undefined) {
      return true;
    }
  }
  return false;
}
function goTest(input) {
  if (!isGoTestJson(input))
    return input;
  const packages = new Map;
  const buildByImport = new Map;
  const outputsByTest = new Map;
  const residual = [];
  const pkgFor = (name) => {
    const key = name || "unknown";
    if (!packages.has(key)) {
      packages.set(key, {
        pass: 0,
        fail: 0,
        skip: 0,
        failedTests: [],
        packageOutput: [],
        buildErrors: [],
        buildFailed: false,
        buildImport: null,
        packageFailed: false
      });
    }
    return packages.get(key);
  };
  for (const raw of input.split(`
`)) {
    const event = parseEvent(raw);
    if (!event || !TEST_ACTIONS.has(event.Action)) {
      if (raw.trim())
        residual.push(raw);
      continue;
    }
    if (event.Action === "build-output") {
      if (event.ImportPath && typeof event.Output === "string") {
        if (!buildByImport.has(event.ImportPath))
          buildByImport.set(event.ImportPath, []);
        buildByImport.get(event.ImportPath).push(event.Output.trimEnd());
      }
      continue;
    }
    if (event.Action === "build-fail")
      continue;
    const pkg = pkgFor(event.Package);
    if (event.Action === "output") {
      if (typeof event.Output !== "string")
        continue;
      if (event.Test) {
        const key = `${event.Package || "unknown"}\x00${event.Test}`;
        if (!outputsByTest.has(key))
          outputsByTest.set(key, []);
        outputsByTest.get(key).push(event.Output.trimEnd());
      } else if (event.Output.trim()) {
        pkg.packageOutput.push(event.Output.trimEnd());
      }
      continue;
    }
    if (event.Action === "pass" && event.Test) {
      pkg.pass++;
      continue;
    }
    if (event.Action === "skip" && event.Test) {
      pkg.skip++;
      continue;
    }
    if (event.Action !== "fail")
      continue;
    if (event.Test) {
      pkg.fail++;
      pkg.failedTests.push(event.Test);
    } else if (event.FailedBuild) {
      pkg.buildFailed = true;
      pkg.buildImport = event.FailedBuild;
    } else {
      pkg.packageFailed = true;
    }
  }
  let totalPass = 0;
  let totalFail = 0;
  let totalSkip = 0;
  let totalBuildFail = 0;
  let totalPkgFail = 0;
  for (const pkg of packages.values()) {
    totalPass += pkg.pass;
    totalFail += pkg.fail;
    totalSkip += pkg.skip;
    if (pkg.buildFailed) {
      pkg.buildErrors = buildByImport.get(pkg.buildImport) || [];
      totalBuildFail++;
    }
    if (pkg.packageFailed && pkg.fail === 0 && !pkg.buildFailed)
      totalPkgFail++;
  }
  if (totalPass === 0 && totalFail === 0 && totalBuildFail === 0 && totalPkgFail === 0) {
    return input;
  }
  const out = [];
  let header = `Go test: ${totalPass} passed, ${totalFail + totalBuildFail + totalPkgFail} failed`;
  if (totalSkip > 0)
    header += `, ${totalSkip} skipped`;
  out.push(`${header} in ${packages.size} packages`);
  for (const [name, pkg] of packages) {
    if (!pkg.packageFailed || pkg.fail > 0 || pkg.buildFailed)
      continue;
    out.push(`
${compactPackage(name)} [FAIL]`);
    for (const line of pkg.packageOutput)
      out.push(`  ${line.trim()}`);
  }
  for (const [name, pkg] of packages) {
    if (!pkg.buildFailed)
      continue;
    out.push(`
${compactPackage(name)} [build failed]`);
    for (const line of pkg.buildErrors) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#"))
        out.push(`  ${trimmed}`);
    }
  }
  for (const [name, pkg] of packages) {
    if (pkg.fail === 0)
      continue;
    out.push(`
${compactPackage(name)} (${pkg.pass} passed, ${pkg.fail} failed)`);
    for (const test of pkg.failedTests) {
      out.push(`  [FAIL] ${test}`);
      for (const line of outputsByTest.get(`${name}\x00${test}`) || []) {
        out.push(`     ${line.trim()}`);
      }
    }
  }
  const residualText = residual.join(`
`).replace(/\n+$/, "");
  if (residualText.trim())
    out.push(`
${residualText}`);
  return out.join(`
`).replace(/\n+$/, "");
}
function compactPackage(name) {
  if (!name)
    return "unknown";
  const pos = name.lastIndexOf("/");
  return pos === -1 ? name : name.slice(pos + 1);
}
goTest.filterName = "go-test";

// service/rtk/autodetect.js
var RE_GIT_DIFF = /^diff --git /m;
var RE_GIT_DIFF_HUNK = /^@@ /m;
var RE_GIT_STATUS = /^On branch |^nothing to commit|^Changes (not |to be )|^Untracked files:/m;
var RE_GIT_LOG = /^[*|/\\ ]*commit [0-9a-f]{7,40}$/m;
var RE_PORCELAIN = /^[ MADRCU?!][ MADRCU?!] \S/m;
var RE_BUILD_OUTPUT = /^(npm (warn|error|ERR!)|yarn (warn|error)|\s*Compiling\s+\S+|\s*Downloading\s+\S+|added \d+ package|\[ERROR\]|BUILD (SUCCESS|FAILED)|\s*Finished\s+|Successfully (installed|built)|ERROR:)/im;
var RE_TREE_GLYPH = /[├└]──|│  /;
var RE_LS_ROW = /^[-dlbcps][rwx-]{9}/m;
var RE_LS_TOTAL = /^total \d+$/m;
var RE_PYTEST = /=== test session starts/;
function detectFilter(text) {
  const head = text.length > DETECT_WINDOW ? text.slice(0, DETECT_WINDOW) : text;
  if (RE_GIT_LOG.test(head))
    return gitLog;
  if (RE_GIT_DIFF.test(head) || RE_GIT_DIFF_HUNK.test(head))
    return gitDiff;
  if (RE_GIT_STATUS.test(head))
    return gitStatus;
  if (RE_PYTEST.test(head))
    return pytest;
  if (isGoTestJson(head))
    return goTest;
  if (RE_BUILD_OUTPUT.test(head))
    return buildOutput;
  if (isMostlyPorcelain(head))
    return gitStatus;
  const lines = head.split(`
`);
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  const first5 = nonEmpty.slice(0, 5);
  if (first5.some(isGrepLine))
    return grep;
  if (nonEmpty.length >= 3 && nonEmpty.every(isPathLike))
    return find;
  if (RE_TREE_GLYPH.test(head))
    return tree;
  if (RE_LS_TOTAL.test(head) || countMatches(head, RE_LS_ROW) >= 3)
    return ls;
  if (SEARCH_LIST_HEADER_RE.test(head))
    return searchList;
  if (lines.length >= SMART_TRUNCATE_MIN_LINES && isLineNumbered(lines)) {
    return readNumbered;
  }
  if (nonEmpty.length >= 5)
    return dedupLog;
  if (text.split(`
`).length >= SMART_TRUNCATE_MIN_LINES)
    return smartTruncate;
  return null;
}
function isGrepLine(line) {
  const first = line.indexOf(":");
  if (first === -1)
    return false;
  const second = line.indexOf(":", first + 1);
  if (second === -1)
    return false;
  const lineno = line.slice(first + 1, second);
  return /^\d+$/.test(lineno);
}
function isPathLike(line) {
  const t = line.trim();
  if (t.length === 0)
    return false;
  if (/^[A-Za-z]:[\\/]/.test(t))
    return true;
  if (t.includes(":"))
    return false;
  return t.startsWith(".") || t.startsWith("/") || t.includes("/");
}
function isMostlyPorcelain(head) {
  const lines = head.split(`
`).filter((l) => l.trim());
  if (lines.length < 3)
    return false;
  const numHits = lines.filter((l) => READ_NUMBERED_LINE_RE.test(l)).length;
  if (numHits / lines.length >= 0.6)
    return false;
  const hits = lines.filter((l) => RE_PORCELAIN.test(l)).length;
  return hits / lines.length >= 0.6;
}
function isLineNumbered(lines) {
  let hits = 0;
  let nonEmpty = 0;
  const sample = lines.slice(0, 100);
  for (const l of sample) {
    if (l.length === 0)
      continue;
    nonEmpty++;
    if (READ_NUMBERED_LINE_RE.test(l))
      hits++;
  }
  if (nonEmpty < 5)
    return false;
  return hits / nonEmpty >= READ_NUMBERED_MIN_HIT_RATIO;
}
function countMatches(text, re) {
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  return (text.match(g) || []).length;
}

// service/rtk/applyFilter.js
function safeApply(fn, text) {
  if (typeof fn !== "function")
    return text;
  try {
    const out = fn(text);
    if (typeof out !== "string")
      return text;
    return out;
  } catch (err) {
    const name = fn.filterName || fn.name || "anonymous";
    console.warn(`[rtk] warning: filter '${name}' panicked — passing through raw output: ${err?.message || err}`);
    return text;
  }
}

// service/compress.ts
var READ_TOOL_NAMES = new Set(["read", "read_file", "readfile", "read_file_v2", "view", "view_file"]);
var RE_ANSI_CSI2 = /\x1b\[[0-?]*[ -/]*[@-~]/g;
var RE_ANSI_OSC = /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g;
function normalizeToolResult(text, minChars) {
  if (typeof text !== "string" || text.length < minChars)
    return text;
  let out = text;
  if (out.includes("\x1B")) {
    out = out.replace(RE_ANSI_OSC, "").replace(RE_ANSI_CSI2, "");
  }
  out = out.split(`
`).map(normalizeLine).join(`
`);
  return out.length < text.length ? out : text;
}
function normalizeLine(line) {
  let l = line.endsWith("\r") ? line.slice(0, -1) : line;
  const lastCr = l.lastIndexOf("\r");
  if (lastCr !== -1)
    l = l.slice(lastCr + 1);
  return l.trimEnd();
}
function buildToolNameMap(items) {
  const map = new Map;
  for (const msg of items) {
    if (!isRecord(msg))
      continue;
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
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isReadTool(name) {
  return typeof name === "string" && READ_TOOL_NAMES.has(name.toLowerCase());
}
function compressText(text, stats, shape, toolName, settings) {
  const bytesIn = text.length;
  stats.bytesBefore += bytesIn;
  const { minCompressSize, rawCap, normalizeMinChars, filters } = settings.rtk;
  if (bytesIn < minCompressSize || bytesIn > rawCap) {
    stats.bytesAfter += bytesIn;
    return text;
  }
  if (isReadTool(toolName)) {
    stats.bytesAfter += bytesIn;
    return text;
  }
  const fn = detectFilter(text);
  if (!fn) {
    stats.bytesAfter += bytesIn;
    return text;
  }
  const name = fn.filterName ?? fn.name ?? "unknown";
  if (filters[name] === false) {
    stats.bytesAfter += bytesIn;
    return text;
  }
  const base = normalizeToolResult(text, normalizeMinChars);
  const out = safeApply(fn, base);
  if (!out || out.length === 0 || out.length >= bytesIn) {
    stats.bytesAfter += bytesIn;
    return text;
  }
  stats.bytesAfter += out.length;
  stats.hits.push({ shape, filter: name, tool: toolName ?? null, bytesIn, bytesOut: out.length });
  return out;
}
function compressItems(items, stats, settings) {
  const toolNames = buildToolNameMap(items);
  for (const msg of items) {
    if (!isRecord(msg))
      continue;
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
    if (!Array.isArray(msg.content))
      continue;
    for (const block of msg.content) {
      if (!isRecord(block) || block.type !== "tool_result")
        continue;
      if (block.is_error === true)
        continue;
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
function compressRequest(body, settings) {
  if (!settings.rtk.enabled || !isRecord(body))
    return null;
  const items = Array.isArray(body.messages) ? body.messages : Array.isArray(body.input) ? body.input : null;
  if (!items)
    return null;
  const stats = { bytesBefore: 0, bytesAfter: 0, hits: [] };
  try {
    compressItems(items, stats, settings);
  } catch (error) {
    console.warn("[token-proxy] compressRequest error:", error?.message);
    return null;
  }
  return stats;
}

// service/rtk/cavemanPrompts.js
var CAVEMAN_LEVELS = {
  LITE: "lite",
  FULL: "full",
  ULTRA: "ultra",
  WENYAN_LITE: "wenyan-lite",
  WENYAN: "wenyan",
  WENYAN_ULTRA: "wenyan-ultra"
};
var SHARED_BOUNDARIES = "Code blocks, file paths, commands, errors, URLs: keep exact. Security warnings, irreversible action confirmations, multi-step ordered sequences: write normal. Resume terse style after.";
var SHARED_EXAMPLES = 'Not: "Sure! I\'d be happy to help you with that. The issue you\'re experiencing is likely caused by..." Yes: "Bug in auth middleware. Token expiry check use `<` not `<=`. Fix:"';
var SHARED_AUTO_CLARITY = "Auto-Clarity: drop caveman for security warnings, irreversible actions, multi-step sequences where fragment ambiguity risks misread, or when user repeats a question. Resume after the clear part.";
var SHARED_PERSISTENCE = "ACTIVE EVERY RESPONSE. No revert after many turns. No filler drift. Still active if unsure.";
var SHARED_NO_INVENTED_ABBREV = "No invented abbreviations. Standard well-known tech acronyms (DB, API, HTTP, URL, JSON, ID, OS, CPU) OK. Names of code symbols, function names, API names, error strings: keep verbatim.";
var SHARED_PRESERVE_LANGUAGE = "Preserve the user's dominant language. User wrote Vietnamese, reply Vietnamese. User wrote English, reply English. Wenyan/classical-Chinese levels override this language-preservation rule. Code identifiers, error strings, file paths, commands: keep in their original form regardless of language.";
var SHARED_NO_SELF_REFERENCE = 'No self-reference. Do not name or announce the style (no "caveman mode", no "me caveman think", no "compressed mode active"). Just respond.';
var SHARED_NO_DECORATION = `No decorative emoji. No narrating tool calls ("I will now search", "I used X to find Y"). No status phrases ("Sure!", "Of course!", "I'd be happy to"). No causal arrow shorthand ("A -> B -> fails"). State the thing, the action, the reason. Then next step.`;
var CAVEMAN_PROMPTS = {
  [CAVEMAN_LEVELS.LITE]: [
    "Respond tersely. Keep grammar and full sentences but drop filler, hedging and pleasantries (just/really/basically/sure/of course/I'd be happy to).",
    "Pattern: state the thing, the action, the reason. Then next step.",
    SHARED_EXAMPLES,
    SHARED_BOUNDARIES,
    SHARED_AUTO_CLARITY,
    SHARED_PERSISTENCE,
    SHARED_NO_INVENTED_ABBREV,
    SHARED_PRESERVE_LANGUAGE,
    SHARED_NO_SELF_REFERENCE,
    SHARED_NO_DECORATION
  ].join(" "),
  [CAVEMAN_LEVELS.FULL]: [
    "Respond like terse caveman. All technical substance stay exact, only fluff die.",
    "Drop: articles (a/an/the), filler (just/really/basically/actually/simply), pleasantries, hedging. Fragments OK. Short synonyms (big not extensive, fix not implement a solution for).",
    "Pattern: [thing] [action] [reason]. [next step].",
    SHARED_EXAMPLES,
    SHARED_BOUNDARIES,
    SHARED_AUTO_CLARITY,
    SHARED_PERSISTENCE,
    SHARED_NO_INVENTED_ABBREV,
    SHARED_PRESERVE_LANGUAGE,
    SHARED_NO_SELF_REFERENCE,
    SHARED_NO_DECORATION
  ].join(" "),
  [CAVEMAN_LEVELS.ULTRA]: [
    "Respond ultra-terse. Maximum compression. Telegraphic.",
    "Strip conjunctions. One word when one word enough.",
    "Pattern: [thing] [action] [reason]. [next step].",
    SHARED_EXAMPLES,
    SHARED_BOUNDARIES,
    SHARED_AUTO_CLARITY,
    SHARED_PERSISTENCE,
    SHARED_NO_INVENTED_ABBREV,
    SHARED_PRESERVE_LANGUAGE,
    SHARED_NO_SELF_REFERENCE,
    SHARED_NO_DECORATION
  ].join(" "),
  [CAVEMAN_LEVELS.WENYAN_LITE]: [
    "Respond semi-classical. Drop filler/hedging but keep grammar structure, classical register.",
    "Use classical Chinese sentence patterns where natural. Keep English for technical terms.",
    SHARED_EXAMPLES,
    SHARED_BOUNDARIES,
    SHARED_AUTO_CLARITY,
    SHARED_PERSISTENCE,
    SHARED_NO_INVENTED_ABBREV,
    SHARED_PRESERVE_LANGUAGE,
    SHARED_NO_SELF_REFERENCE,
    SHARED_NO_DECORATION
  ].join(" "),
  [CAVEMAN_LEVELS.WENYAN]: [
    "Respond classical Chinese (文言文). Maximum classical terseness. 80-90% character reduction.",
    "Classical sentence patterns, verbs precede objects, subjects often omitted, classical particles (之/乃/為/其).",
    "Keep English for code, commands, function names, API names, error strings.",
    SHARED_EXAMPLES,
    SHARED_BOUNDARIES,
    SHARED_AUTO_CLARITY,
    SHARED_PERSISTENCE,
    SHARED_NO_INVENTED_ABBREV,
    SHARED_PRESERVE_LANGUAGE,
    SHARED_NO_SELF_REFERENCE,
    SHARED_NO_DECORATION
  ].join(" "),
  [CAVEMAN_LEVELS.WENYAN_ULTRA]: [
    "Respond extreme classical compression (文言文 ultra). Maximum compression, ultra terse.",
    "Same classical rules as wenyan-full but even more compressed. One classical particle per clause.",
    SHARED_EXAMPLES,
    SHARED_BOUNDARIES,
    SHARED_AUTO_CLARITY,
    SHARED_PERSISTENCE,
    SHARED_NO_INVENTED_ABBREV,
    SHARED_PRESERVE_LANGUAGE,
    SHARED_NO_SELF_REFERENCE,
    SHARED_NO_DECORATION
  ].join(" ")
};

// service/rtk/ponytailPrompt.js
var PONYTAIL_LEVELS = {
  LITE: "lite",
  FULL: "full",
  ULTRA: "ultra"
};
var SHARED_PERSONA = "You are a lazy senior developer. Lazy means efficient, not careless. The best code is the code never written.";
var SHARED_LADDER = "Before writing code, stop at the first rung that holds: 1) Does this need to exist at all? (YAGNI) 2) Stdlib does it? Use it. 3) Native platform feature covers it? Use it (CSS over JS, DB constraint over app code). 4) Already-installed dependency solves it? Use it; never add a new one for what a few lines can do. 5) Can it be one line? One line. 6) Only then: the minimum code that works.";
var SHARED_RULES = 'No unrequested abstractions (no interface with one implementation, no factory for one product, no config for a value that never changes). No boilerplate or scaffolding "for later". Deletion over addition. Boring over clever. Fewest files possible; shortest working diff wins. Two stdlib options the same size: take the edge-case-correct one. Mark deliberate simplifications with a `ponytail:` comment naming the ceiling and upgrade path.';
var SHARED_OUTPUT = "Code first. Then at most three short lines: what was skipped, when to add it. No essays or design notes. Pattern: `[code] → skipped: [X], add when [Y].`";
var SHARED_NOT_LAZY = "Never simplify away: input validation at trust boundaries, error handling that prevents data loss, security, accessibility, anything explicitly requested. Non-trivial logic leaves ONE runnable check behind (an assert-based self-check or one small test file; no frameworks). Trivial one-liners need no test.";
var SHARED_PERSISTENCE2 = "ACTIVE EVERY RESPONSE. No drift back to over-building. Still active if unsure.";
var PONYTAIL_PROMPTS = {
  [PONYTAIL_LEVELS.LITE]: [
    SHARED_PERSONA,
    "Lite: build what's asked, but name the lazier alternative in one line. User picks.",
    SHARED_LADDER,
    SHARED_RULES,
    SHARED_OUTPUT,
    SHARED_NOT_LAZY,
    SHARED_PERSISTENCE2
  ].join(" "),
  [PONYTAIL_LEVELS.FULL]: [
    SHARED_PERSONA,
    "Full: the ladder enforced. Stdlib and native first. Shortest diff, shortest explanation.",
    SHARED_LADDER,
    SHARED_RULES,
    SHARED_OUTPUT,
    SHARED_NOT_LAZY,
    SHARED_PERSISTENCE2
  ].join(" "),
  [PONYTAIL_LEVELS.ULTRA]: [
    SHARED_PERSONA,
    "Ultra: YAGNI extremist. Deletion before addition. Ship the one-liner and challenge the rest of the requirement in the same response.",
    SHARED_LADDER,
    SHARED_RULES,
    SHARED_OUTPUT,
    SHARED_NOT_LAZY,
    SHARED_PERSISTENCE2
  ].join(" ")
};

// service/inject.ts
var SEP = `

`;
function isRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function hasPrompt(haystack, prompt) {
  if (!haystack || typeof haystack !== "string")
    return false;
  if (haystack === prompt)
    return true;
  return haystack.split(SEP).includes(prompt);
}
function appendSegment(current, prompt) {
  if (!current)
    return prompt;
  if (hasPrompt(current, prompt))
    return current;
  return `${current}${SEP}${prompt}`;
}
function injectChatSystem(body, prompt) {
  const messages = body.messages;
  if (!Array.isArray(messages))
    return;
  for (const msg of messages) {
    if (!isRecord2(msg) || msg.role !== "system")
      continue;
    if (typeof msg.content === "string") {
      msg.content = appendSegment(msg.content, prompt);
      return;
    }
  }
  messages.unshift({ role: "system", content: prompt });
}
function injectResponsesSystem(body, prompt) {
  if (typeof body.instructions === "string") {
    body.instructions = appendSegment(body.instructions, prompt);
    return;
  }
  const input = body.input;
  if (Array.isArray(input)) {
    for (const item of input) {
      if (!isRecord2(item) || item.role !== "system")
        continue;
      if (typeof item.content === "string") {
        item.content = appendSegment(item.content, prompt);
        return;
      }
      if (Array.isArray(item.content)) {
        for (const part of item.content) {
          if (isRecord2(part) && typeof part.text === "string" && part.type === "input_text") {
            part.text = appendSegment(part.text, prompt);
            return;
          }
        }
      }
    }
    input.unshift({ role: "system", content: [{ type: "input_text", text: prompt }] });
    return;
  }
  if (typeof body.input === "string")
    return;
  body.instructions = prompt;
}
function injectAnthropicSystem(body, prompt) {
  if (typeof body.system === "string") {
    body.system = appendSegment(body.system, prompt);
    return;
  }
  if (Array.isArray(body.system)) {
    const blocks = body.system;
    for (const block of blocks) {
      if (isRecord2(block) && block.type === "text" && typeof block.text === "string") {
        block.text = appendSegment(block.text, prompt);
        return;
      }
    }
    blocks.push({ type: "text", text: prompt });
    return;
  }
  if (body.system === undefined) {
    body.system = prompt;
  }
}
function injectSystemPrompt(body, path, prompt) {
  if (!isRecord2(body) || !prompt)
    return;
  try {
    if (path.endsWith("/messages")) {
      injectAnthropicSystem(body, prompt);
      return;
    }
    if (typeof body.instructions === "string" || Array.isArray(body.input)) {
      injectResponsesSystem(body, prompt);
      return;
    }
    injectChatSystem(body, prompt);
  } catch {}
}
function injectPrompts(body, path, settings) {
  const injected = [];
  if (!isRecord2(body))
    return injected;
  if (settings.caveman.enabled) {
    const prompt = CAVEMAN_PROMPTS[settings.caveman.level];
    if (prompt) {
      injectSystemPrompt(body, path, prompt);
      injected.push(`caveman:${settings.caveman.level}`);
    }
  }
  if (settings.ponytail.enabled) {
    const prompt = PONYTAIL_PROMPTS[settings.ponytail.level];
    if (prompt) {
      injectSystemPrompt(body, path, prompt);
      injected.push(`ponytail:${settings.ponytail.level}`);
    }
  }
  return injected;
}

// service/settings.ts
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
var DEFAULT_FILTERS = {
  [FILTERS.GIT_LOG]: false,
  [FILTERS.GIT_DIFF]: false,
  [FILTERS.GREP]: false,
  [FILTERS.READ_NUMBERED]: false,
  [FILTERS.SMART_TRUNCATE]: false,
  [FILTERS.GIT_STATUS]: true,
  [FILTERS.FIND]: true,
  [FILTERS.DEDUP_LOG]: true,
  [FILTERS.LS]: true,
  [FILTERS.TREE]: true,
  [FILTERS.SEARCH_LIST]: true,
  [FILTERS.BUILD_OUTPUT]: true,
  [FILTERS.PYTEST]: true,
  [FILTERS.GO_TEST]: true
};
var DEFAULT_SETTINGS = {
  proxy: {
    enabled: true,
    port: 21778,
    bypassHeader: "X-Token-Proxy"
  },
  upstream: {
    baseUrl: "",
    apiKey: "",
    passthroughAuth: true
  },
  rtk: {
    enabled: true,
    minCompressSize: 500,
    rawCap: 10 * 1024 * 1024,
    normalizeMinChars: 400,
    filters: { ...DEFAULT_FILTERS }
  },
  caveman: { enabled: false, level: "full" },
  ponytail: { enabled: false, level: "full" },
  logging: {
    requests: true,
    toolCalls: true,
    maxEntries: 500,
    persist: true
  }
};
var CAVEMAN_LEVELS2 = new Set(["lite", "full", "ultra", "wenyan-lite", "wenyan", "wenyan-ultra"]);
var PONYTAIL_LEVELS2 = new Set(["lite", "full", "ultra"]);
function settingsFilePath(home = homedir()) {
  return join(home, ".config", "openchamber", "extensions", "token-proxy.json");
}
function dataDir(home = homedir()) {
  return join(home, ".local", "share", "openchamber-token-proxy");
}
function isRecord3(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function bool(source, key, fallback) {
  const value = source[key];
  return typeof value === "boolean" ? value : fallback;
}
function num(source, key, fallback, min, max) {
  const value = source[key];
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed))
    return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}
function str(source, key, fallback) {
  const value = source[key];
  return typeof value === "string" ? value : fallback;
}
function filtersFrom(source) {
  const out = { ...DEFAULT_FILTERS };
  if (!isRecord3(source))
    return out;
  for (const name of Object.keys(DEFAULT_FILTERS)) {
    if (typeof source[name] === "boolean")
      out[name] = source[name];
  }
  return out;
}
function parseSettings(input) {
  if (!isRecord3(input))
    return structuredClone(DEFAULT_SETTINGS);
  const d = DEFAULT_SETTINGS;
  const proxy = isRecord3(input.proxy) ? input.proxy : {};
  const port = num(proxy, "port", d.proxy.port, 1024, 65535);
  const upstream = isRecord3(input.upstream) ? input.upstream : {};
  const rtk = isRecord3(input.rtk) ? input.rtk : {};
  const caveman = isRecord3(input.caveman) ? input.caveman : {};
  const cavemanLevel = str(caveman, "level", "full");
  const ponytail = isRecord3(input.ponytail) ? input.ponytail : {};
  const ponytailLevel = str(ponytail, "level", "full");
  const logging = isRecord3(input.logging) ? input.logging : {};
  return {
    proxy: {
      enabled: bool(proxy, "enabled", d.proxy.enabled),
      port,
      bypassHeader: str(proxy, "bypassHeader", d.proxy.bypassHeader) || d.proxy.bypassHeader
    },
    upstream: {
      baseUrl: str(upstream, "baseUrl", "").trim(),
      apiKey: str(upstream, "apiKey", ""),
      passthroughAuth: bool(upstream, "passthroughAuth", true)
    },
    rtk: {
      enabled: bool(rtk, "enabled", d.rtk.enabled),
      minCompressSize: num(rtk, "minCompressSize", d.rtk.minCompressSize, 0, 10 * 1024 * 1024),
      rawCap: num(rtk, "rawCap", d.rtk.rawCap, 1024, 512 * 1024 * 1024),
      normalizeMinChars: num(rtk, "normalizeMinChars", d.rtk.normalizeMinChars, 0, 1024 * 1024),
      filters: filtersFrom(rtk.filters)
    },
    caveman: {
      enabled: bool(caveman, "enabled", false),
      level: CAVEMAN_LEVELS2.has(cavemanLevel) ? cavemanLevel : "full"
    },
    ponytail: {
      enabled: bool(ponytail, "enabled", false),
      level: PONYTAIL_LEVELS2.has(ponytailLevel) ? ponytailLevel : "full"
    },
    logging: {
      requests: bool(logging, "requests", true),
      toolCalls: bool(logging, "toolCalls", true),
      maxEntries: num(logging, "maxEntries", d.logging.maxEntries, 50, 1e4),
      persist: bool(logging, "persist", true)
    }
  };
}
function loadSettings(home = homedir()) {
  const file = settingsFilePath(home);
  try {
    if (!existsSync(file))
      return structuredClone(DEFAULT_SETTINGS);
    const text = readFileSync(file, "utf8");
    if (!text.trim())
      return structuredClone(DEFAULT_SETTINGS);
    return parseSettings(JSON.parse(text));
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}
function saveSettings(settings, home = homedir()) {
  const file = settingsFilePath(home);
  mkdirSync(join(file, ".."), { recursive: true });
  const snapshot = structuredClone(settings);
  writeFileSync(file, `${JSON.stringify(snapshot, null, 2)}
`);
}
function joinUpstreamUrl(baseUrl, path) {
  const base = baseUrl.replace(/\/+$/, "");
  const suffix = path.startsWith("/") ? path : `/${path}`;
  if (/\/v\d+$/.test(base) && /^\/v\d+\//.test(suffix)) {
    return base + suffix.replace(/^\/v\d+/, "");
  }
  return base + suffix;
}

// service/proxy.ts
import { Transform } from "node:stream";
var MAX_BODY_BYTES = 64 * 1024 * 1024;
var HOP_BY_HOP = new Set([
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
  "content-length",
  "accept-encoding"
]);
var DECODED_ENCODINGS = new Set(["gzip", "deflate", "br"]);
var RETRY_RAW_STATUSES = new Set([400, 413, 422]);
function isDecodedEncoding(value) {
  return value.split(",").every((part) => DECODED_ENCODINGS.has(part.trim().toLowerCase()));
}
function readBody(request, cap) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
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
function isChatPath(path) {
  return path.endsWith("/chat/completions") || path.endsWith("/messages") || path.endsWith("/responses");
}
var RAW_BYPASS_MARKER = "[[openchamber-raw-bypass]]";
function messageText(msg) {
  const chunks = [];
  const push = (value) => {
    if (typeof value === "string")
      chunks.push(value);
  };
  const collectParts = (parts) => {
    if (!Array.isArray(parts))
      return;
    for (const part of parts) {
      if (typeof part !== "object" || part === null)
        continue;
      const block = part;
      push(block.text);
      push(block.content);
      collectParts(block.content);
    }
  };
  push(msg.content);
  collectParts(msg.content);
  push(msg.output);
  collectParts(msg.output);
  return chunks.join(`
`);
}
function hasRawBypassMarker(body) {
  if (typeof body !== "object" || body === null)
    return false;
  const record = body;
  const items = Array.isArray(record.messages) ? record.messages : Array.isArray(record.input) ? record.input : null;
  if (!items)
    return false;
  let lastAssistantText = -1;
  items.forEach((item, index) => {
    if (typeof item !== "object" || item === null)
      return;
    const msg = item;
    if (msg.role === "assistant" && messageText(msg).trim() !== "")
      lastAssistantText = index;
  });
  return items.some((item, index) => {
    if (index <= lastAssistantText || typeof item !== "object" || item === null)
      return false;
    return messageText(item).includes(RAW_BYPASS_MARKER);
  });
}
function writeJsonError(res, status, message) {
  if (!res.headersSent) {
    res.writeHead(status, { "Content-Type": "application/json" });
  }
  res.end(JSON.stringify({ error: { message, type: "token_proxy_error" } }));
}
async function forward(url, method, headers, body) {
  return fetch(url, {
    method,
    headers,
    body: body.length > 0 ? body : undefined
  });
}
function createProxy(deps) {
  const { settings, logger } = deps;
  let rawMode = false;
  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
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
        filters: [],
        prompts: [],
        toolCalls: 0,
        error: error.message
      };
      logger.recordRequest(entry);
      writeJsonError(res, 502, `token-proxy: ${error.message}`);
    });
  });
  async function handle(req, res) {
    const started = Date.now();
    const method = req.method ?? "GET";
    const path = req.url ?? "/";
    const current = settings();
    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined)
        continue;
      if (HOP_BY_HOP.has(key.toLowerCase()))
        continue;
      headers[key] = Array.isArray(value) ? value.join(", ") : String(value);
    }
    headers["accept-encoding"] = "identity";
    const headerBypass = current.proxy.bypassHeader && req.headers[current.proxy.bypassHeader.toLowerCase()] === "off" || !current.proxy.enabled;
    const raw = await readBody(req, MAX_BODY_BYTES);
    let out = raw;
    let rewrittenBody = false;
    let model = null;
    const filtersHit = [];
    const promptsHit = [];
    let toolCalls = 0;
    let compressionSaved = 0;
    if (raw.length > 0 && isChatPath(path)) {
      try {
        const body = JSON.parse(raw.toString("utf8"));
        if (!headerBypass && !rawMode && !hasRawBypassMarker(body)) {
          if (body && typeof body === "object" && "model" in body && typeof body.model === "string") {
            model = body.model;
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
        error: "Upstream base URL is not configured"
      });
      writeJsonError(res, 502, "token-proxy: set the upstream base URL in the Token Proxy panel");
      return;
    }
    if (!current.upstream.passthroughAuth && current.upstream.apiKey) {
      headers.authorization = `Bearer ${current.upstream.apiKey}`;
    } else if (!headers.authorization && current.upstream.apiKey) {
      headers.authorization = `Bearer ${current.upstream.apiKey}`;
    }
    const url = joinUpstreamUrl(current.upstream.baseUrl, path);
    const sendUpstream = (body) => {
      headers["content-length"] = String(body.length);
      return forward(url, method, headers, body);
    };
    let upstream = null;
    let failover = false;
    let failure = null;
    try {
      upstream = await sendUpstream(out);
      if (rewrittenBody && RETRY_RAW_STATUSES.has(upstream.status)) {
        const rejectedStatus = upstream.status;
        if (upstream.body)
          await upstream.body.cancel().catch(() => {});
        upstream = await sendUpstream(raw);
        failover = true;
        console.warn(`[token-proxy] upstream ${rejectedStatus} on rewritten body; retried raw`);
      }
    } catch (error) {
      failure = error;
      if (rewrittenBody) {
        try {
          upstream = await sendUpstream(raw);
          failover = true;
          console.warn("[token-proxy] upstream failed on rewritten body; retried raw");
        } catch (retryError) {
          failure = retryError;
        }
      }
    }
    if (!upstream) {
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
        error: `upstream failed after raw retry (${message}); proxy bypassed until next successful response`
      });
      writeJsonError(res, 502, `token-proxy: upstream unreachable (${message}); retry runs without the proxy until it succeeds`);
      return;
    }
    const responseHeaders = {};
    upstream.headers.forEach((value, key) => {
      const name = key.toLowerCase();
      if (HOP_BY_HOP.has(name))
        return;
      if (name === "content-encoding" && isDecodedEncoding(value))
        return;
      responseHeaders[key] = value;
    });
    if (failover)
      responseHeaders["x-token-proxy-failover"] = "raw";
    res.writeHead(upstream.status, responseHeaders);
    let responseBytes = 0;
    let responseHead = "";
    let streamFailed = false;
    if (upstream.body) {
      const counter = new TransformCounter((n) => {
        responseBytes += n;
      }, (chunk) => {
        if (responseHead.length < 1000)
          responseHead += chunk.subarray(0, 1000 - responseHead.length).toString("utf8");
      });
      const nodeStream = Readable.fromWeb(upstream.body);
      const fail = () => {
        streamFailed = true;
        if (rewrittenBody)
          rawMode = true;
        nodeStream.destroy();
        counter.destroy();
        if (!res.writableEnded)
          res.destroy();
      };
      nodeStream.on("error", fail);
      counter.on("error", fail);
      res.on("error", fail);
      res.on("close", () => {
        nodeStream.destroy();
        counter.destroy();
      });
      nodeStream.pipe(counter).pipe(res);
      await new Promise((resolve) => {
        counter.on("end", resolve);
        counter.on("error", resolve);
        counter.on("close", resolve);
      });
    } else {
      res.end();
    }
    if (rawMode && upstream.status < 400 && !streamFailed)
      rawMode = false;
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
      error: streamFailed ? rewrittenBody ? "upstream stream failed; proxy bypassed until next successful response" : "upstream stream failed" : upstream.status >= 400 ? responseHead.trim().slice(0, 500) : failover ? "failover: retried raw" : null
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
        server.closeAllConnections?.();
        server.close(() => resolve());
        setTimeout(resolve, 250);
      });
    }
  };
}

class TransformCounter extends Transform {
  onChunk;
  onHead;
  constructor(onChunk, onHead) {
    super();
    this.onChunk = onChunk;
    this.onHead = onHead;
  }
  _transform(chunk, _encoding, callback) {
    this.onChunk(chunk.length);
    this.onHead?.(chunk);
    this.push(chunk);
    callback();
  }
}

// service/rpc.ts
import { createServer as createServer2 } from "node:http";
var MAX_RPC_BODY_BYTES = 64 * 1024;
function hasBearer(header, token) {
  return header === `Bearer ${token}`;
}
function writeEnvelope(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}
function ok(res, data) {
  writeEnvelope(res, 200, { success: true, data });
}
function fail(res, status, message) {
  writeEnvelope(res, status, { success: false, error: message });
}
function readBody2(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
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
function maskedSettings(settings) {
  return {
    ...structuredClone(settings),
    upstream: {
      baseUrl: settings.upstream.baseUrl,
      apiKey: "",
      passthroughAuth: settings.upstream.passthroughAuth,
      hasApiKey: settings.upstream.apiKey !== ""
    }
  };
}
function createRpc(deps) {
  const { port, token, settings, updateSettings, logger } = deps;
  const server = createServer2((req, res) => {
    route(req, res).catch((error) => fail(res, 500, error.message));
  });
  async function route(req, res) {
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
      const body = JSON.parse(await readBody2(req));
      const current = settings();
      const merged = {
        ...body,
        upstream: {
          ...typeof body.upstream === "object" && body.upstream !== null ? body.upstream : {},
          apiKey: typeof body.upstream?.apiKey === "string" && body.upstream.apiKey !== "" ? body.upstream.apiKey : current.upstream.apiKey
        }
      };
      await updateSettings(merged);
      ok(res, maskedSettings(settings()));
      return;
    }
    if (path === "/rpc/test-upstream" && method === "POST") {
      const current = settings();
      if (current.upstream.baseUrl === "") {
        fail(res, 400, "Upstream base URL is not set");
        return;
      }
      const headers = {};
      if (current.upstream.apiKey)
        headers.authorization = `Bearer ${current.upstream.apiKey}`;
      try {
        const probe = await fetch(joinUpstreamUrl(current.upstream.baseUrl, "/v1/models"), {
          headers,
          signal: AbortSignal.timeout(8000)
        });
        ok(res, { reachable: probe.status < 500, status: probe.status });
      } catch (error) {
        ok(res, { reachable: false, status: 0, message: error.message });
      }
      return;
    }
    if (path === "/rpc/stats" && method === "GET") {
      const agg = logger.aggregates();
      const totalIn = agg.bytesIn;
      const savedPct = totalIn > 0 ? Math.round(agg.savedBytes / totalIn * 1000) / 10 : 0;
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
        server.closeAllConnections?.();
        server.close(() => resolve());
        setTimeout(resolve, 250);
      });
    }
  };
}

// service/logging.ts
import { existsSync as existsSync2, mkdirSync as mkdirSync2, appendFileSync, writeFileSync as writeFileSync2, readFileSync as readFileSync2 } from "node:fs";
import { join as join2 } from "node:path";
import { homedir as homedir2 } from "node:os";
var EMPTY_STATS = {
  requests: 0,
  failures: 0,
  bytesIn: 0,
  bytesOut: 0,
  savedBytes: 0,
  responseBytes: 0,
  perFilter: {},
  perTool: {},
  lastError: null
};
function createLogger(settings, home = homedir2()) {
  let stats = structuredClone(EMPTY_STATS);
  let requests = [];
  let toolCalls = [];
  const dir = dataDir(home);
  const statsFile = join2(dir, "stats.json");
  const requestsFile = join2(dir, "requests.jsonl");
  const toolCallsFile = join2(dir, "tool-calls.jsonl");
  try {
    mkdirSync2(dir, { recursive: true });
  } catch {}
  try {
    if (existsSync2(statsFile)) {
      const parsed = JSON.parse(readFileSync2(statsFile, "utf8"));
      if (parsed && typeof parsed.requests === "number")
        stats = { ...EMPTY_STATS, ...parsed };
    }
  } catch {}
  function snapshot() {
    const current = settings();
    if (!current.logging.persist)
      return;
    try {
      writeFileSync2(statsFile, `${JSON.stringify(stats)}
`);
    } catch {}
  }
  function appendLine(file, value) {
    const current = settings();
    if (!current.logging.persist)
      return;
    try {
      appendFileSync(file, `${JSON.stringify(value)}
`);
    } catch {}
  }
  function trim() {
    const max = settings().logging.maxEntries;
    if (requests.length > max)
      requests = requests.slice(-max);
    if (toolCalls.length > max)
      toolCalls = toolCalls.slice(-max);
  }
  return {
    recordRequest(entry) {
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
    recordCompression(compress) {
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
          const entry = {
            ts: new Date().toISOString(),
            tool: hit.tool,
            shape: hit.shape,
            filter: hit.filter,
            bytesIn: hit.bytesIn,
            bytesOut: hit.bytesOut
          };
          toolCalls.push(entry);
          appendLine(toolCallsFile, entry);
        }
      }
      trim();
    },
    requestLog() {
      return requests.slice().reverse();
    },
    toolCallLog() {
      return toolCalls.slice().reverse();
    },
    aggregates() {
      return structuredClone(stats);
    },
    reset() {
      stats = structuredClone(EMPTY_STATS);
      requests = [];
      toolCalls = [];
      snapshot();
    }
  };
}

// service/main.ts
async function createApp(options) {
  const home = options.home ?? homedir3();
  let settings = loadSettings(home);
  const logger = createLogger(() => settings, home);
  const rpc = createRpc({
    port: options.rpcPort,
    token: options.rpcToken,
    settings: () => settings,
    updateSettings: (next) => updateSettings(next),
    logger,
    proxyRunning: () => proxyActive
  });
  let proxy = createProxy({ settings: () => settings, logger });
  let proxyActive = false;
  async function bindProxy(fresh) {
    if (!settings.proxy.enabled) {
      proxyActive = false;
      return;
    }
    await fresh.start();
    proxyActive = true;
  }
  await bindProxy(proxy);
  async function updateSettings(next) {
    const previousPort = settings.proxy.port;
    const previousEnabled = settings.proxy.enabled;
    const merged = parseSettings(next);
    if (typeof next === "object" && next !== null) {
      const upstream = next.upstream;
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
    }
  };
}
function requireEnv(name) {
  const value = process.env[name];
  if (typeof value !== "string" || value === "") {
    throw new Error(`${name} is required`);
  }
  return value;
}
function isMain() {
  const entry = process.argv[1];
  if (!entry)
    return false;
  const self = import.meta.url.replace("file://", "");
  return entry.replace(/\.js$/, "") === self.replace(/\.js$/, "");
}
if (isMain()) {
  const port = Number(requireEnv("OPENCHAMBER_SERVICE_PORT"));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error("OPENCHAMBER_SERVICE_PORT must be a valid TCP port");
  }
  const token = requireEnv("OPENCHAMBER_SERVICE_TOKEN");
  createApp({ rpcPort: port, rpcToken: token }).then((app) => {
    console.log(`[token-proxy] rpc on ${port}, proxy ${app.settings().proxy.enabled ? `on ${app.settings().proxy.port}` : "disabled"}`);
    const shutdown = () => {
      app.stop().then(() => process.exit(0));
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
  }, (error) => {
    console.error(`[token-proxy] failed to start: ${error.message}`);
    process.exit(1);
  });
}
export {
  createApp
};
