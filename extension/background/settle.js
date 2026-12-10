// Before the first snapshot of a page, wait (briefly) for it to go quiet: no agent-tab request in flight and no
// DOM changes for a moment. Single-page apps often render their content after `load`, so a snapshot taken right
// away reads a half-built page. This runs once per document, so later snapshots of the same page cost nothing.

import { registry } from "./tabs.js";
import { sendToContent } from "./dom.js";

const inflight = new Map(); // tabId -> Map(requestId -> startedAt)
const lastActivity = new Map(); // tabId -> when a request last started or ended
const generation = new Map(); // tabId -> top-level commits seen
const settled = new Map(); // tabId -> generation already settled

const MAX_SETTLE_MS = Number(globalThis.BROWSE_SETTLE_MS ?? 2000);
const NET_QUIET_MS = 300;
const DOM_QUIET_MS = 250;
const LONG_REQUEST_MS = 4000; // long polls and streams don't hold a snapshot back
const IGNORED_TYPES = new Set(["websocket", "beacon", "ping", "csp_report", "speculative"]);

browser.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (d.tabId < 0 || !registry.has(d.tabId) || IGNORED_TYPES.has(d.type)) return;
    let m = inflight.get(d.tabId);
    if (!m) inflight.set(d.tabId, (m = new Map()));
    m.set(d.requestId, Date.now());
    lastActivity.set(d.tabId, Date.now());
  },
  { urls: ["<all_urls>"] },
);
const done = (d) => {
  if (inflight.get(d.tabId)?.delete(d.requestId)) lastActivity.set(d.tabId, Date.now());
};
browser.webRequest.onCompleted.addListener(done, { urls: ["<all_urls>"] });
browser.webRequest.onErrorOccurred.addListener(done, { urls: ["<all_urls>"] });

browser.webNavigation.onCommitted.addListener(({ tabId, frameId }) => {
  if (frameId === 0) generation.set(tabId, (generation.get(tabId) || 0) + 1);
});

browser.tabs.onRemoved.addListener((tabId) => {
  inflight.delete(tabId);
  lastActivity.delete(tabId);
  generation.delete(tabId);
  settled.delete(tabId);
});

function busyRequests(tabId) {
  const m = inflight.get(tabId);
  if (!m) return 0;
  const now = Date.now();
  let n = 0;
  for (const [id, started] of m) {
    if (now - started > 60_000) m.delete(id); // a request Firefox never finished for us
    else if (now - started < LONG_REQUEST_MS) n++;
  }
  return n;
}

export async function settleForSnapshot(tabId, frameId = 0) {
  if (frameId !== 0 || MAX_SETTLE_MS <= 0) return;
  const gen = generation.get(tabId) || 0;
  if (settled.get(tabId) === gen) return;
  settled.set(tabId, gen);
  const deadline = Date.now() + MAX_SETTLE_MS;
  let quietSince = busyRequests(tabId) ? 0 : lastActivity.get(tabId) || 1; // 1: quiet since forever
  while (Date.now() < deadline) {
    if (busyRequests(tabId)) quietSince = 0;
    else if (!quietSince) quietSince = Date.now();
    if (quietSince && Date.now() - quietSince >= NET_QUIET_MS) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const left = deadline - Date.now();
  if (left > 50) await sendToContent(tabId, 0, "domQuiet", { quietMs: DOM_QUIET_MS, timeoutMs: left }).catch(() => {});
}
