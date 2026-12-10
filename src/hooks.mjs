// Hooks: commands the relay runs when something happens in Firefox, such as an agent handing a tab to you.
//
// ~/.config/browse-firefox/hooks.json:
//   { "hooks": { "handoff.start": [{ "command": "~/.config/browse-firefox/hooks/notify-macos.sh" }], "*": [...] } }
//
// Each command runs through /bin/sh with the event as JSON on stdin and as BROWSE_* environment variables.
// Agent-written text (the hand-off message, page titles) arrives only as data: scripts must quote it, and must
// never paste it into a shell command or an AppleScript source.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { CONFIG_DIR, STATE_DIR, ROOT, ensurePrivateDir } from "./paths.mjs";

export const HOOKS_FILE = process.env.BROWSE_FIREFOX_HOOKS || path.join(CONFIG_DIR, "hooks.json");
export const HOOKS_DIR = path.join(CONFIG_DIR, "hooks");
export const EVENTS_LOG = path.join(STATE_DIR, "events.jsonl");
export const EVENTS = ["handoff.start", "handoff.end", "tab.lent", "tab.returned"];
const EVENTS_LOG_MAX = 512 * 1024;
const DEFAULT_TIMEOUT_S = 30;

const expandHome = (p) => (p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);

export function readHooks() {
  let raw;
  try {
    raw = fs.readFileSync(HOOKS_FILE, "utf8");
  } catch {
    return { hooks: {}, file: HOOKS_FILE, exists: false };
  }
  let cfg;
  try {
    cfg = JSON.parse(raw);
  } catch (err) {
    return { hooks: {}, file: HOOKS_FILE, exists: true, error: `hooks.json isn't valid JSON: ${err.message}` };
  }
  const hooks = {};
  for (const [event, list] of Object.entries(cfg?.hooks || {})) {
    hooks[event] = [].concat(list || []).map((h) => (typeof h === "string" ? { command: h } : h)).filter((h) => h && typeof h.command === "string" && h.enabled !== false);
  }
  return { hooks, file: HOOKS_FILE, exists: true };
}

export function hooksFor(event, hooks = readHooks().hooks) {
  return [...(hooks[event] || []), ...(event !== "*" ? hooks["*"] || [] : [])];
}

/** The BROWSE_* environment a hook sees for an event. */
export function hookEnv(event, data, bin) {
  const env = { ...process.env, BROWSE_EVENT: event, BROWSE_EVENT_JSON: JSON.stringify({ event, ...data }) };
  // Firefox starts the relay with a minimal PATH; give hooks the usual tool locations.
  env.PATH = [env.PATH, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].filter(Boolean).join(":");
  if (bin) env.BROWSE_FIREFOX_BIN = bin;
  const map = { tabId: "BROWSE_TAB_ID", handoffId: "BROWSE_HANDOFF_ID", message: "BROWSE_HANDOFF_MESSAGE", url: "BROWSE_URL", origin: "BROWSE_ORIGIN", title: "BROWSE_TITLE", outcome: "BROWSE_OUTCOME", waitedMs: "BROWSE_WAITED_MS", session: "BROWSE_SESSION", at: "BROWSE_AT" };
  for (const [k, name] of Object.entries(map)) if (data?.[k] != null) env[name] = String(data[k]);
  return env;
}

function appendEventLog(event, data) {
  try {
    ensurePrivateDir(STATE_DIR);
    try {
      if (fs.statSync(EVENTS_LOG).size > EVENTS_LOG_MAX) fs.renameSync(EVENTS_LOG, `${EVENTS_LOG}.1`);
    } catch {}
    fs.appendFileSync(EVENTS_LOG, `${JSON.stringify({ event, ...data })}\n`, { mode: 0o600 });
  } catch {}
}

/** Run one hook; resolves with how it went (never rejects). */
export function runHook(hook, event, data, { bin, log = () => {} } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const timeoutMs = Math.max(1, Number(hook.timeoutSeconds) || DEFAULT_TIMEOUT_S) * 1000;
    let child;
    try {
      child = spawn("/bin/sh", ["-c", expandHome(hook.command)], { env: hookEnv(event, data, bin), cwd: os.homedir(), stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      log(`hook ${event} failed to start: ${err.message}`);
      return resolve({ command: hook.command, ok: false, error: err.message });
    }
    let output = "";
    const keep = (c) => {
      if (output.length < 4000) output += c.toString("utf8");
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ event, ...data }));
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      log(`hook ${event} error: ${err.message}`);
      resolve({ command: hook.command, ok: false, error: err.message });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const ok = code === 0;
      const result = { command: hook.command, ok, code, signal: signal || undefined, ms: Date.now() - started, output: output.trim() || undefined };
      log(`hook ${event} ${JSON.stringify(hook.command)} -> ${signal ? `killed (${signal})` : `exit ${code}`} in ${result.ms}ms${ok || !result.output ? "" : `: ${result.output.slice(0, 300)}`}`);
      resolve(result);
    });
  });
}

/** Log the event and run every hook configured for it, in parallel. */
export async function dispatchEvent(event, data, { bin, log = () => {} } = {}) {
  appendEventLog(event, data);
  const { hooks, error } = readHooks();
  if (error) log(error);
  const list = hooksFor(event, hooks);
  return Promise.all(list.map((h) => runHook(h, event, data, { bin, log })));
}

// ---------- default hooks ----------

export const BUNDLED_HOOKS_DIR = path.join(ROOT, "hooks");

/** Write a starter hooks.json (and copy the bundled scripts) unless the user already has one. */
export function initHooks({ force = false } = {}) {
  ensurePrivateDir(CONFIG_DIR);
  fs.mkdirSync(HOOKS_DIR, { recursive: true });
  const copied = [];
  for (const name of fs.readdirSync(BUNDLED_HOOKS_DIR)) {
    const dest = path.join(HOOKS_DIR, name);
    if (fs.existsSync(dest) && !force) continue;
    fs.copyFileSync(path.join(BUNDLED_HOOKS_DIR, name), dest);
    fs.chmodSync(dest, 0o755);
    copied.push(dest);
  }
  if (fs.existsSync(HOOKS_FILE) && !force) return { file: HOOKS_FILE, created: false, copied };
  const notify = process.platform === "darwin" ? path.join(HOOKS_DIR, "notify-macos.sh") : path.join(HOOKS_DIR, "notify-linux.sh");
  const cfg = {
    $comment: "Commands browse-firefox runs on events. Each gets the event as JSON on stdin and BROWSE_* env vars. Events: handoff.start, handoff.end, tab.lent, tab.returned, or * for all.",
    hooks: {
      "handoff.start": [{ command: notify, timeoutSeconds: 30 }],
      "handoff.end": [{ command: notify, timeoutSeconds: 10 }],
    },
  };
  fs.writeFileSync(HOOKS_FILE, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  return { file: HOOKS_FILE, created: true, copied };
}

export function sampleEvent(event) {
  const base = { tabId: 0, handoffId: "h-test", message: "Sign in to example.com, then click Continue.", url: "https://example.com/login", origin: "https://example.com", title: "Sign in · Example", session: "agent-test", at: new Date().toISOString(), test: true };
  if (event === "handoff.end") return { ...base, outcome: "continued", waitedMs: 4200 };
  if (event.startsWith("tab.")) return { tabId: 0, url: base.url, title: base.title, at: base.at, test: true };
  return base;
}
