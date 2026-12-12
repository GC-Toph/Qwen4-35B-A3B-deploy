import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition, createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import { Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

// Local approval layer, NOT an OS sandbox. Load only trusted extensions.
const WIN = process.platform === "win32";
const FILE_TOOLS = new Set(["read", "edit", "write"]);
const SEARCH_TOOLS = new Set(["grep", "find", "ls"]);
const WALK_LIMIT = 20000;
const MAX_SEARCH_BYTES = 8 * 1024 * 1024;
const SKIP_RECURSIVE = new Set(["node_modules", "__pycache__", ".venv", "venv"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const BLOCK = (reason: string) => ({ block: true as const, reason });
const fail = (message: string): never => { throw new Error(message); };

// JSON.stringify escapes C0 inside string values. Escape remaining control /
// formatting characters, including bidi, zero-width, and Unicode line breaks.
// Preserve only the structural newlines produced by JSON.stringify itself.
export function printableJSON(value: unknown): string {
  const text = JSON.stringify(value, null, 2);
  if (typeof text !== "string") fail("Cannot serialize tool arguments.");
  return text.replace(/[^\S\r\n\t]|[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, ch => {
    if (ch === " " || ch === "\n") return ch;
    return Array.from(ch).map(c => {
      const n = c.codePointAt(0)!;
      return n <= 0xffff ? "\\u" + n.toString(16).padStart(4, "0") : "\\u{" + n.toString(16) + "}";
    }).join("");
  });
}

function sensitive(segment: string): boolean {
  const s = segment.toLowerCase();
  return /^(?:\.git|\.pi|\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.docker|\.config|\.vscode-server|\.agents|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.htpasswd|\.env(?:[._-].*)?|\.envrc|\.npm)$/i.test(s) ||
    /^(?:appdata|credentials?|secrets?|tokens?|passwords?|id_rsa|id_ed25519|id_ecdsa|id_dsa|private_key|private-key|api\.key|auth\.json|models\.json|settings\.json|ntuser\.dat|authorized_keys|known_hosts)$/i.test(s) ||
    /(?:^|[._-])(?:secret|credential|password|passwd|token|api[_-]?key)s?(?:[._-]|$)/i.test(s) ||
    /\.(?:pem|key|pfx|p12|kdbx|ppk|jks|keystore)$/i.test(s);
}

function validateSpelling(s: string): void {
  if (!s || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]|[^\S ]/u.test(s) || /^[~@]/.test(s)) fail("Ambiguous or control-bearing path.");
  // No UNC, device namespace, ADS, drive-relative, shell globs, or Pi shorthand.
  if (/^[\\/]{2}|^[A-Za-z]:(?![\\/])/.test(s)) fail("UNC/device/drive-relative paths are denied.");
  const rest = s.replace(/^[A-Za-z]:[\\/]/, "");
  if (/[:*?<>|\"]/.test(rest)) fail("Ambiguous path syntax.");
  for (const part of rest.split(/[\\/]/)) {
    if (!part || part === ".") continue;
    if (part === ".." || /[ .]$/.test(part) || /~[0-9]/.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(part)) fail("Traversal, alias, or reserved path component.");
  }
}

// Compare actual canonical paths conservatively, including case, after realpath.
function inside(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}
function sameOrAncestor(a: string, b: string): boolean {
  const norm = (s: string) => WIN ? s.toLowerCase() : s;
  return inside(norm(a), norm(b));
}
function canonical(p: string): string { return fs.realpathSync.native(p); }
function statIfPresent(p: string): fs.Stats | undefined {
  try { return fs.lstatSync(p); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; }
}

export function workspace(cwd: string): string {
  if (!cwd || !path.isAbsolute(cwd)) fail("Current directory must be absolute.");
  validateSpelling(cwd);
  const root = canonical(cwd);
  validateSpelling(root);
  if (!fs.statSync(root).isDirectory()) fail("Workspace must be a directory.");
  if (sameOrAncestor(root, canonical(os.homedir())) || root === path.parse(root).root) fail("Home, its ancestors, and drive roots are forbidden workspaces.");
  if (root.slice(path.parse(root).root.length).split(path.sep).some(sensitive)) fail("Protected workspace path.");
  return root;
}

export function checkedPath(root: string, cwd: string, raw: unknown, tool: string): string {
  if (typeof raw !== "string") fail("Missing or invalid path.");
  validateSpelling(raw);
  const base = canonical(cwd);
  if (!inside(root, base)) fail("Current directory is outside workspace.");
  // On Windows path.resolve handles both slash conventions. On POSIX reject
  // backslashes so this gate and the underlying tool cannot disagree on them.
  if (!WIN && raw.includes("\\")) fail("Ambiguous backslash path.");
  const requested = path.resolve(base, raw);
  if (!inside(root, requested)) fail("Path is outside workspace or uses noncanonical casing.");
  const rel = path.relative(root, requested);
  if (!rel) {
    if (SEARCH_TOOLS.has(tool)) return root;
    fail("File tool cannot access the workspace root.");
  }
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) fail("Path outside workspace.");
  const segments = rel.split(path.sep);
  let current = root;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (sensitive(segment)) fail("Protected path component.");
    current = path.join(current, segment);
    const st = statIfPresent(current);
    if (!st) {
      if (tool !== "write") fail("Target does not exist.");
      // Remaining components are still validated in this loop.
      continue;
    }
    if (st.isSymbolicLink()) fail("Symbolic link or junction denied.");
    const resolved = canonical(current);
    validateSpelling(resolved);
    if (!inside(root, resolved) || resolved.slice(root.length + 1).split(path.sep).some(sensitive)) fail("Resolved path is outside workspace or protected.");
    // Reject aliases, including case variants on Windows, conservatively.
    if (resolved !== current) fail("Noncanonical path spelling; use the actual filename.");
    const leaf = i === segments.length - 1;
    if (!leaf && !st.isDirectory()) fail("Parent is not a directory.");
    if (leaf) {
      if (st.isDirectory() && SEARCH_TOOLS.has(tool)) continue;
      if (tool === "ls" || tool === "find") fail("Directory required.");
      if (!st.isFile() || st.nlink !== 1) fail("Only ordinary single-link files are permitted.");
    }
  }
  return current;
}

// Best-effort content guard. Never send the sampled bytes to the model.
// Filename rules are the primary guard; this is NOT a general DLP scanner.
export function obviousSecret(file: string): boolean {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) return true;
    const buf = Buffer.alloc(Math.min(st.size, 128 * 1024));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, n).toString("utf8");
    return /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|PuTTY-User-Key-File-|(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:ghp_|github_pat_|sk-proj-|xox[baprs]-)[A-Za-z0-9_-]{16,}/.test(text);
  } finally { fs.closeSync(fd); }
}

function boundedInt(raw: unknown, fallback: number, max: number): number {
  return typeof raw === "number" && Number.isFinite(raw) ? Math.max(1, Math.min(max, Math.floor(raw))) : fallback;
}
function globMatcher(raw: unknown): (rel: string) => boolean {
  if (typeof raw !== "string" || !raw || raw.length > 512 || /[\p{Cc}\p{Cf}\\]/u.test(raw) || raw.startsWith("!") || raw.startsWith("/") || raw.split("/").includes("..")) fail("Use a positive relative glob (e.g. **/*.ts).");
  const pattern = raw.replace(/^(?:\.\/)+/, "");
  if (typeof path.matchesGlob !== "function") fail("Safe glob requires Node.js 22 or newer.");
  return rel => path.matchesGlob(pattern.includes("/") ? rel : rel.split("/").at(-1)!, pattern);
}
function* safeEntries(root: string, base: string, recursive: boolean, signal: AbortSignal | undefined, state: { examined: number; limited: boolean; skipped: number }): Generator<{ file: string; rel: string; dir: boolean }> {
  const stack = [base];
  while (stack.length) {
    if (signal?.aborted) fail("Search cancelled.");
    const dir = stack.pop()!;
    checkedPath(root, root, dir, "ls");
    const handle = fs.opendirSync(dir);
    try {
      let ent: fs.Dirent | null;
      while ((ent = handle.readSync()) !== null) {
        if (signal?.aborted) fail("Search cancelled.");
        if (++state.examined > WALK_LIMIT) { state.limited = true; return; }
        const file = path.join(dir, ent.name);
        if (sensitive(ent.name) || ent.isSymbolicLink()) { state.skipped++; continue; }
        let isDir: boolean;
        try {
          const st = fs.lstatSync(file);
          isDir = st.isDirectory();
          checkedPath(root, root, file, isDir ? "ls" : "read");
          if (recursive && isDir && SKIP_RECURSIVE.has(ent.name.toLowerCase())) { state.skipped++; continue; }
        } catch { state.skipped++; continue; }
        const rel = path.relative(base, file).split(path.sep).join("/");
        yield { file, rel, dir: isDir };
        if (recursive && isDir) stack.push(file);
      }
    } finally { handle.closeSync(); }
  }
}

// Preserve all characters when wrapping; delimiters make trailing spaces visible.
// Refuse a line rather than silently clipping approval content.
export function wrapExact(text: string, width: number): string[] {
  const out: string[] = [];
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  for (const line of text.split("\n")) {
    let chunk = "", used = 0;
    for (const { segment } of segmenter.segment(line)) {
      const w = visibleWidth(segment);
      if (w > width || w < 0) fail("Cannot display approval content at this width.");
      if (used + w > width) { out.push(chunk); chunk = ""; used = 0; }
      chunk += segment; used += w;
    }
    out.push(chunk);
  }
  return out;
}
function fileIdentity(p: string): string {
  try {
    const st = fs.lstatSync(p, { bigint: true });
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw e;
  }
}
function dirIdentity(p: string): string {
  const st = fs.statSync(p, { bigint: true });
  return [st.dev, st.ino].join(":");
}

export function classify(tool: string, input: Record<string, unknown>) {
  if (!SHELL_TOOLS.has(tool)) return { level: "WRITE", flags: ["May create or overwrite file content."] };
  const cmd = String(input.command ?? "");
  const flags = ["Arbitrary shell execution: may bypass every file-path rule."];
  if (/\b(?:rm|rmdir|del|erase|remove-item|format|diskpart|mkfs|shred|truncate|clear-content)\b/i.test(cmd) || /\bgit\s+(?:clean|reset|checkout|restore)\b/i.test(cmd)) flags.push("Possible deletion, destructive reset, or disk operation.");
  if (/\b(?:sudo|runas|start-process|icacls|takeown|chmod|chown|reg(?:\.exe)?)\b/i.test(cmd)) flags.push("Possible privilege, permission, or system change.");
  if (/\b(?:curl|wget|invoke-webrequest|invoke-restmethod|scp|ssh|rsync|nc|netcat)\b/i.test(cmd)) flags.push("Possible network transfer or remote execution.");
  if (/(?:\.ssh|\.env|api[_.-]?key|credential|password|secret|token)/i.test(cmd)) flags.push("Possible credential access or disclosure.");
  if (/[|;&><`\n]|\$\(|\b(?:python|node|powershell|pwsh|cmd|bash|sh|eval|exec|npm|pip)\b/i.test(cmd)) flags.push("Compound command, redirection, interpreter, or indirect execution.");
  return { level: flags.length > 1 ? "CRITICAL" : "HIGH", flags };
}

// Literal command recognition, not a shell parser. Anything outside this small
// grammar falls through to the ordinary approval path. No expansion or exec.
export function simpleInspection(raw: unknown): { kind: "pwd" } | { kind: "ls"; all: boolean; long: boolean } | undefined {
  if (typeof raw !== "string" || /[^a-zA-Z.\/ \t-]/.test(raw)) return undefined;
  const tokens = raw.trim().split(/[ \t]+/);
  if (tokens.length === 1 && tokens[0] === "pwd") return { kind: "pwd" };
  if (tokens.shift() !== "ls") return undefined;
  let all = false, long = false;
  if (["-a", "-l", "-la", "-al", "-A", "-lA", "-Al"].includes(tokens[0])) {
    const option = tokens.shift()!;
    all = /[aA]/.test(option); long = option.includes("l");
  }
  if (tokens.length === 1 && (tokens[0] === "." || tokens[0] === "./")) tokens.shift();
  if (tokens.length) return undefined;
  return { kind: "ls", all, long };
}

export default function (pi: ExtensionAPI) {
  // No configuration required. Mode is session-local and never persisted.
  type SafetyMode = "on" | "auto" | "off";
  let mode: SafetyMode = "on";
  let generation = 0;
  let switching = false;
  const shellEnabled = process.env.PI_SAFE_ALLOW_SHELL !== "0";
  const ownFile = canonical(typeof __filename === "string" ? __filename : fileURLToPath(import.meta.url));
  let tail: Promise<unknown> = Promise.resolve();
  let uiFault = false;
  // Single-use approvals for the exact bash call; never authorize a prefix.
  const bashApprovals = new Map<string, string>();
  pi.on("agent_end", async () => { bashApprovals.clear(); });
  let root: string | undefined;
  let rootIdentity = "";
  let startupError = "Workspace has not been initialized.";

  function showStatus(ctx: any) {
    const label = mode === "off" ? "Gate v6 OFF | UNRESTRICTED" :
      !root ? "Gate v6 BLOCKED" :
      `Gate v6 ${mode.toUpperCase()} | Shell ${shellEnabled ? "ASK" : "OFF"}`;
    ctx.ui.setStatus("safety", ctx.ui.theme?.fg(mode === "off" ? "error" : mode === "auto" ? "warning" : "success", label) ?? label);
  }

  pi.on("session_start", async (_event, ctx) => {
    mode = "on"; generation++; switching = false;
    bashApprovals.clear();
    try { root = workspace(ctx.cwd); rootIdentity = dirIdentity(root); startupError = ""; }
    catch (e) { root = undefined; startupError = String(e); }
    showStatus(ctx);
    ctx.ui.notify(root ? "Safety Gate v6 ON. /safety for modes." : "Safety Gate v6: " + startupError, root ? "info" : "warning");
  });
  pi.on("session_shutdown", async () => {
    mode = "on"; generation++; switching = false; bashApprovals.clear();
  });

  // This is a user slash command, not an LLM tool. Never persist mode.
  pi.registerCommand("safety", {
    description: "View or change session safety: /safety [on|auto|off]",
    async handler(args, ctx) {
      const requested = args.trim().toLowerCase();
      if (!requested || requested === "status") {
        ctx.ui.notify(`Safety ${mode.toUpperCase()} | workspace: ${root ?? "unavailable"} | /safety on|auto|off`, mode === "off" ? "warning" : "info");
        return;
      }
      if (requested !== "on" && requested !== "auto" && requested !== "off") {
        ctx.ui.notify("Usage: /safety [on|auto|off]", "warning"); return;
      }
      if (!ctx.hasUI || ctx.mode !== "tui" || !ctx.isIdle() || ctx.hasPendingMessages() || switching) {
        ctx.ui.notify("Stop the active run and use /safety in an idle interactive terminal.", "warning"); return;
      }
      if (requested === mode) { showStatus(ctx); return; }
      if (requested === "auto" && !root) { ctx.ui.notify(startupError, "warning"); return; }
      switching = true;
      const epoch = generation;
      try {
        // A stronger mode never needs confirmation. Relaxation requires an
        // exact typed word; Enter alone or cancelling cannot approve it.
        const rank = { on: 0, auto: 1, off: 2 };
        if (rank[requested] > rank[mode]) {
          const message = requested === "off"
            ? "OFF disables this gate: unrestricted file access, shell and other tools. Type OFF"
            : "AUTO permits edits and new files without approval. Existing file overwrite and real shell still ask. Type AUTO";
          const response = await ctx.ui.input(message, "");
          if (response !== requested.toUpperCase()) { ctx.ui.notify("Safety mode unchanged.", "info"); return; }
        }
        if (generation !== epoch || !ctx.isIdle() || ctx.hasPendingMessages()) return;
        bashApprovals.clear(); generation++; mode = requested;
        showStatus(ctx);
        ctx.ui.notify(`Safety ${mode.toUpperCase()} for this session only.`, mode === "off" ? "warning" : "info");
      } catch { ctx.ui.notify("Safety mode unchanged: confirmation failed.", "warning"); }
      finally { switching = false; }
    },
  });

  // FIFO approval queue. A failed dialog cannot poison the queue.
  function enqueue<T>(job: () => Promise<T>): Promise<T> {
    const next = tail.then(job, job);
    tail = next.then(() => undefined, () => undefined);
    return next;
  }

  function assertWorkspace(cwd: string): string {
    if (!root) fail(startupError);
    if (workspace(cwd) !== root || dirIdentity(root!) !== rootIdentity) fail("Workspace identity changed.");
    return root!;
  }

  // Replace recursive read-only tools with bounded, filtered implementations.
  // Never delegate a directory to rg/fd: it might include hidden credentials.
  const originalGrep = createGrepToolDefinition(process.cwd());
  const originalFind = createFindToolDefinition(process.cwd());
  const originalLs = createLsToolDefinition(process.cwd());
  const stateForWalk = () => ({ examined: 0, limited: false, skipped: 0 });
  const resultText = (lines: string[], state: ReturnType<typeof stateForWalk>, limited: boolean, empty: string) => {
    const bounded: string[] = [];
    let total = 0;
    for (const line of lines) {
      const bytes = Buffer.byteLength(line) + 1;
      if (total + bytes > 50 * 1024) { limited = true; break; }
      bounded.push(line); total += bytes;
    }
    let text = bounded.join("\n") || empty;
    if (limited || state.limited) text += "\n[Result/scan limit reached; narrow the search.]";
    if (state.skipped) text += `\n[${state.skipped} protected, linked, unreadable or excluded entries skipped.]`;
    return { content: [{ type: "text" as const, text }], details: undefined };
  };
  pi.registerTool({ ...originalLs, defaultActive: true,
    promptSnippet: "List workspace directory entries without shell or approval.",
    promptGuidelines: ["Use ls (not bash ls/dir) for listing workspace directories. It is read-only and needs no approval."],
    description: "List directory entries. In ON/AUTO, only permitted workspace entries are shown; protected paths and links are excluded.",
    async execute(_id, args, signal, _update, ctx) {
      if (switching) fail("Safety mode is changing.");
      if (mode === "off") return originalLs.execute(_id, args, signal, _update, ctx);
      const cwd = ctx?.cwd ?? process.cwd();
      const r = assertWorkspace(cwd), base = checkedPath(r, cwd, args.path ?? ".", "ls");
      const state = stateForWalk(), lines: string[] = [];
      const limit = boundedInt(args.limit, 500, 1000);
      let limited = false;
      for (const e of safeEntries(r, base, false, signal, state)) {
        if (lines.length >= limit) { limited = true; break; }
        lines.push(e.rel + (e.dir ? "/" : ""));
      }
      return resultText(lines.sort(), state, limited, "(empty directory)");
    }
  });
  pi.registerTool({ ...originalFind, defaultActive: true,
    promptSnippet: "Find workspace paths by glob without shell or approval.",
    promptGuidelines: ["Use find (not bash find) for finding workspace files by glob; no approval is needed."],
    description: "Find paths by glob. In ON/AUTO, only positive relative globs are supported; protected paths, links and common dependency directories are skipped; .gitignore is not implemented.",
    async execute(_id, args, signal, _update, ctx) {
      if (switching) fail("Safety mode is changing.");
      if (mode === "off") return originalFind.execute(_id, args, signal, _update, ctx);
      const cwd = ctx?.cwd ?? process.cwd();
      const r = assertWorkspace(cwd), base = checkedPath(r, cwd, args.path ?? ".", "find");
      const match = globMatcher(args.pattern), state = stateForWalk(), lines: string[] = [];
      const limit = boundedInt(args.limit, 1000, 2000);
      let limited = false;
      for (const e of safeEntries(r, base, true, signal, state)) {
        if (!match(e.rel)) continue;
        if (lines.length >= limit) { limited = true; break; }
        lines.push(e.rel + (e.dir ? "/" : ""));
      }
      return resultText(lines, state, limited, "No matching paths found");
    }
  });
  pi.registerTool({ ...originalGrep, defaultActive: true,
    promptSnippet: "Search workspace file contents without shell or approval.",
    promptGuidelines: ["Use grep for text search and read for file contents instead of bash grep/rg/cat; these workspace tools do not need approval."],
    description: "Search files by regex or literal string. In ON/AUTO, protected paths, links, large files and common dependency directories are skipped. Optional positive relative glob; .gitignore is not implemented.",
    async execute(id, args, signal, _update, ctx) {
      if (switching) fail("Safety mode is changing.");
      if (mode === "off") return originalGrep.execute(id, args, signal, _update, ctx);
      const cwd = ctx?.cwd ?? process.cwd();
      const r = assertWorkspace(cwd), base = checkedPath(r, cwd, args.path ?? ".", "grep");
      const state = stateForWalk(), lines: string[] = [];
      const match = args.glob ? globMatcher(args.glob) : () => true;
      const limit = boundedInt(args.limit, 100, 500);
      const isDir = fs.lstatSync(base).isDirectory();
      const entries = isDir ? safeEntries(r, base, true, signal, state) : [{ file: base, rel: path.basename(base), dir: false }];
      let count = 0, bytes = 0, limited = false;
      for (const e of entries) {
        if (signal?.aborted) fail("Search cancelled.");
        if (e.dir || !match(e.rel)) continue;
        // Revalidate immediately before each delegated single-file search.
        const file = checkedPath(r, r, e.file, "read");
        if (fs.statSync(file).size > MAX_SEARCH_BYTES || obviousSecret(file)) { state.skipped++; continue; }
        const out = await originalGrep.execute(id, { ...args, path: file, glob: undefined, limit: limit - count, context: args.context ? boundedInt(args.context, 1, 10) : 0 }, signal, undefined, ctx);
        const content = out.content[0];
        if (content?.type !== "text" || content.text === "No matches found") continue;
        const block = `${e.rel}:\n${content.text}`;
        if (bytes + Buffer.byteLength(block) > 50 * 1024) { limited = true; break; }
        lines.push(block); bytes += Buffer.byteLength(block);
        count += Math.max(1, content.text.split("\n").filter(line => /^.+?:\d+: /.test(line)).length);
        if (count >= limit || out.details?.matchLimitReached) { limited = true; break; }
      }
      return resultText(lines, state, limited, "No matches found");
    }
  });

  function isOwnTool(tool: string): boolean {
    const meta = pi.getAllTools().find(t => t.name === tool);
    try { return !!meta && canonical(meta.sourceInfo.path) === ownFile; }
    catch { return false; }
  }

  // Only exact forms of ls/pwd are translated to filesystem operations.
  // No shell is spawned on this branch, including for -a/-l variants.
  const originalBash = createBashToolDefinition(process.cwd(), { exposeSessionEnvironment: false });
  pi.registerTool({ ...originalBash,
    description: "Run commands requiring a shell, such as builds and tests. In ON/AUTO all real shell execution requires approval. For listing, searching and reading, use ls/find/grep/read instead. A few exact ls/pwd forms are implemented without a shell.",
    promptSnippet: "Execute approved build/test or other shell commands; prefer read, ls, find, grep for inspection.",
    promptGuidelines: ["Prefer read, ls, find and grep over bash for file inspection. Do not use bash for listing, searching or reading files when a dedicated tool can do it. Actual shell execution requires human approval in ON/AUTO."],
    async execute(id, args, signal, update, ctx) {
      if (signal?.aborted) fail("Command cancelled.");
      if (switching) fail("Safety mode is changing.");
      if (mode === "off") return originalBash.execute(id, args, signal, update, ctx);
      if (!shellEnabled || !isOwnTool("bash")) fail("Safe bash wrapper disabled or replaced.");
      const r = assertWorkspace(ctx?.cwd ?? process.cwd());
      const safe = simpleInspection(args.command);
      if (safe) {
        bashApprovals.delete(id);
        const state = stateForWalk();
        let output = r;
        if (safe.kind === "ls") {
          const lines: string[] = [];
          let limited = false;
          for (const e of safeEntries(r, r, false, signal, state)) {
            if (!safe.all && e.rel.startsWith(".")) continue;
            if (lines.length >= 1000) { limited = true; break; }
            let entry = e.rel + (e.dir ? "/" : "");
            if (safe.long) {
              const st = fs.lstatSync(checkedPath(r, r, e.file, e.dir ? "ls" : "read"));
              entry = `${e.dir ? "dir " : "file"}  ${st.size} B  ${st.mtime.toISOString()}  ${entry}`;
            }
            lines.push(entry);
          }
          output = resultText(lines.sort(), state, limited, "(empty directory)").content[0].text;
          output += "\n[Safe workspace listing; no shell executed.]";
        }
        return { content: [{ type: "text" as const, text: output }], details: undefined,
          structuredContent: { output, truncated: false } };
      }
      // Reject direct execution or a change in parameters after approval.
      const approved = bashApprovals.get(id);
      bashApprovals.delete(id);
      if (approved === undefined || approved !== JSON.stringify(args)) fail("Exact shell operation has not been approved.");
      return originalBash.execute(id, args, signal, update, ctx);
    }
  });

  async function review(ctx: any, tool: string, risk: ReturnType<typeof classify>, details: string): Promise<boolean> {
    const signal: AbortSignal | undefined = ctx.signal;
    if (uiFault || signal?.aborted) return false;
    let close: ((value: boolean) => void) | undefined;
    let cancelled = false;
    let cancelWait: (value: boolean) => void = () => {};
    const cancellation = new Promise<boolean>(resolve => { cancelWait = resolve; });
    const onAbort = () => {
      cancelled = true;
      // On external abort, close the UI. Quarantine if the UI cannot be proven closed.
      try { close?.(false); } catch { uiFault = true; }
      cancelWait(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const ui = ctx.ui.custom((tui: any, theme: any, _keys: any, done: (v: boolean) => void) => {
        let closed = false;
        close = (value: boolean) => { if (!closed) { closed = true; done(value && !cancelled && !signal?.aborted); } };
        let offset = 0, page = 1, lastWidth = -1, lastRows = -1, lastCols = -1;
        let lines: string[] = [], seen = new Set<number>();
        let ready = false, armed = false, armedRendered = false;
        const complete = () => ready && lines.length > 0 && seen.size === lines.length;
        const sameSize = () => tui.terminal.rows === lastRows && tui.terminal.columns === lastCols;
        const component = {
          capturesViewportInput: true,
          invalidate() {},
          render(width: number): string[] {
            try {
              const rows = tui.terminal.rows, cols = tui.terminal.columns;
              if (width < 44 || rows < 16) { ready = false; armed = false; armedRendered = false; seen.clear(); return [truncateToWidth("Enlarge terminal; Esc denies. No time limit.", width)]; }
              if (width !== lastWidth || rows !== lastRows || cols !== lastCols) {
                lastWidth = width; lastRows = rows; lastCols = cols;
                // Preserve structural line breaks explicitly, no silent clipping.
                lines = wrapExact(details, width - 2);
                offset = 0; seen.clear(); armed = false; armedRendered = false;
              }
              page = Math.max(1, Math.min(10, rows - 15));
              offset = Math.max(0, Math.min(offset, Math.max(0, lines.length - page)));
              const end = Math.min(offset + page, lines.length);
              const body = lines.slice(offset, end).map(s => "|" + s + "|");
              if (body.some(s => visibleWidth(s) > width)) fail("Approval display overflow.");
              while (body.length < page) body.push("");
              ready = true;
              for (let i = offset; i < end; i++) seen.add(i);
              armedRendered = armed;
              const status = armed ? "FINAL: Y = Allow once | Esc/Q = Deny" : complete() ? "A = Review complete; continue to confirmation" : "Review every page before approval";
              return [theme.fg(risk.level === "WRITE" ? "warning" : "error", `SAFETY GATE | ${risk.level} | ${tool}`),
                "-".repeat(width - 2), ...body, "-".repeat(width - 2),
                `Lines ${offset + 1}-${end}/${lines.length} | Seen ${seen.size}`,
                "Up/Down/PgUp/PgDn | Home/End | Esc/Q: Deny",
                theme.fg(armed ? "error" : "warning", status)]
                .map(s => truncateToWidth(s, width));
            } catch { ready = false; armed = false; armedRendered = false; queueMicrotask(() => close?.(false)); return [truncateToWidth("Render failed. Approval denied.", width)]; }
          },
          handleInput(data: string) {
            if (closed || cancelled || signal?.aborted) { close?.(false); return; }
            if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c")) || matchesKey(data, "q")) { close?.(false); return; }
            if (!ready || !sameSize()) { armed = false; armedRendered = false; tui.requestRender(); return; }
            if (matchesKey(data, "a")) { armed = complete(); armedRendered = false; tui.requestRender(); return; }
            if (matchesKey(data, "y")) { if (armed && armedRendered && complete()) close?.(true); return; }
            // Enter never approves. Scrolling disarms final confirmation.
            if (matchesKey(data, Key.up)) offset--;
            else if (matchesKey(data, Key.down)) offset++;
            else if (matchesKey(data, Key.pageUp)) offset -= page;
            else if (matchesKey(data, Key.pageDown)) offset += page;
            else if (matchesKey(data, Key.home)) offset = 0;
            else if (matchesKey(data, Key.end)) offset = lines.length;
            else return;
            armed = false; armedRendered = false;
            offset = Math.max(0, Math.min(offset, Math.max(0, lines.length - page)));
            tui.requestRender();
          },
        };
        if (cancelled || signal?.aborted) queueMicrotask(() => close?.(false));
        return component;
      }, { overlay: false, blocked: { kind: "permission", message: "Review tool operation" } });
      // No wall-clock timeout. External abort can end waiting even if the UI fails.
      let uiSettled = false;
      const observed = Promise.resolve(ui).then(v => { uiSettled = true; return v; }, e => { uiSettled = true; throw e; });
      if (signal?.aborted) onAbort();
      const result = await Promise.race([observed, cancellation]);
      if (cancelled && !uiSettled) uiFault = true;
      return result === true && !cancelled && !signal?.aborted;
    } catch { uiFault = true; return false; }
    finally { signal?.removeEventListener("abort", onAbort); }
  }

  pi.on("tool_call", async (event, ctx) => {
    try {
      if (switching) return BLOCK("Safety mode is changing.");
      if (mode === "off") return undefined;
      const epoch = generation;
      if (!root) return BLOCK(startupError);
      // Verify root and cwd on every call, not just at session startup.
      if (workspace(ctx.cwd) !== root || dirIdentity(root) !== rootIdentity) return BLOCK("Workspace identity changed.");
      const tool = event.toolName;
      const input = event.input as Record<string, unknown>;
      if (SEARCH_TOOLS.has(tool)) {
        if (!isOwnTool(tool)) return BLOCK("Safe search override not active; restart/check extensions.");
        input.path = checkedPath(root, ctx.cwd, input.path ?? ".", tool);
        return undefined;
      }
      const meta = pi.getAllTools().find(t => t.name === tool);
      if (tool === "bash") {
        bashApprovals.delete(event.toolCallId);
        if (!isOwnTool(tool)) return BLOCK("Safe bash wrapper not active.");
        if (!shellEnabled) return BLOCK("Shell disabled by PI_SAFE_ALLOW_SHELL=0.");
        if (simpleInspection(input.command)) return undefined;
      } else if (meta?.sourceInfo?.source !== "builtin" || ![`builtin:${tool}`, `<builtin:${tool}>`].includes(meta.sourceInfo.path)) return BLOCK("Unknown or non-builtin tool denied.");
      if (!FILE_TOOLS.has(tool) && !SHELL_TOOLS.has(tool)) return BLOCK("Tool not enabled by the safety policy; use a bounded read or approved shell.");
      if (SHELL_TOOLS.has(tool) && !shellEnabled) return BLOCK("Shell disabled by PI_SAFE_ALLOW_SHELL=0.");
      if (SHELL_TOOLS.has(tool) && typeof input.command !== "string") return BLOCK("Invalid shell command.");
      let target: string | undefined;
      if (FILE_TOOLS.has(tool)) {
        target = checkedPath(root, ctx.cwd, input.path, tool);
        // Bind the actual argument to the exact validated absolute path.
        input.path = target;
        if (statIfPresent(target) && obviousSecret(target)) return BLOCK("Possible private key or access token in file.");
        if (tool === "read") return undefined;
        // AUTO only bypasses review for a normal edit or creation of a new
        // file. Existing-file write (whole-file replacement) still asks.
        // This is convenience, not a guarantee that an edit is non-destructive.
        if (mode === "auto" && (tool === "edit" || (tool === "write" && !statIfPresent(target)))) return undefined;
      }
      if (!ctx.hasUI || ctx.mode !== "tui") return BLOCK("Interactive TUI approval required.");
      const signal = ctx.signal;
      const snapshot = JSON.stringify(input);
      const targetIdentity = target ? fileIdentity(target) : undefined;
      const risk = classify(tool, input);
      const details = printableJSON({ risk, tool, cwd: ctx.cwd, workspace: root, target, input });
      // Bound render work. Oversized requests are denied, never truncated.
      if (details.length > 200000) return BLOCK("Approval payload too large; split the operation into smaller calls.");
      return await enqueue(async () => {
        if (epoch !== generation || switching) return BLOCK("Safety mode or session changed.");
        if (uiFault) return BLOCK("Approval UI fault; restart Pi before approving another operation.");
        if (signal?.aborted) return BLOCK("Approval cancelled in queue.");
        if (!await review(ctx, tool, risk, details)) return BLOCK("Denied, cancelled, or approval UI failed.");
        if (signal?.aborted || epoch !== generation || switching) return BLOCK("Operation cancelled or safety mode changed.");
        if (JSON.stringify(input) !== snapshot || workspace(ctx.cwd) !== root || dirIdentity(root!) !== rootIdentity) return BLOCK("Arguments or workspace changed during approval.");
        if (target && (checkedPath(root!, ctx.cwd, input.path, tool) !== target || fileIdentity(target) !== targetIdentity)) return BLOCK("Target changed during approval.");
        if (tool === "bash") {
          if (bashApprovals.size >= 1024) return BLOCK("Too many pending shell approvals.");
          bashApprovals.set(event.toolCallId, snapshot);
        }
        return undefined;
      });
    } catch (e) { return BLOCK("Safety validation failed: " + String(e)); }
  });
}
