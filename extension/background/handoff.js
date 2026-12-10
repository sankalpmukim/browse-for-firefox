// Hand-offs: when only a person can continue (login, 2FA, CAPTCHA, payment), the agent waits here until
// you click Continue on the card in the page or on the toolbar button. Only a real (trusted) click counts.
//
// MCP clients cap how long one tool call may run (OpenCode and Codex stop waiting after about 60 s), so an agent
// waits in short rounds: each `handoff` call waits up to `waitMs`, then answers "waiting" while the card stays up,
// and the next call with the same `resumeId` picks the same hand-off up again (or gets the result it missed).

import { registry, pin, expandGroupOf } from "./tabs.js";
import { settings } from "./settings.js";
import { isRecording } from "./recording.js";
import { sendToContent } from "./dom.js";
import { emit } from "./events.js";

const pending = new Map(); // tabId -> { id, message, origin, url, title, startedAt, deadline, timer, waiters:Set }
const unclaimed = new Map(); // handoff id -> { result, finishedAt }: finished while no agent call was waiting
const UNCLAIMED_MS = 30 * 60_000;
let nextId = 1;

export function pendingHandoff(tabId) {
  return pending.get(tabId) || null;
}

/** What `tabs` and `status` show for a tab that is waiting on the user. */
export function handoffSummary(tabId) {
  const h = pending.get(tabId);
  if (!h) return undefined;
  return { id: h.id, message: h.message, startedAt: new Date(h.startedAt).toISOString(), waitingSeconds: Math.round((Date.now() - h.startedAt) / 1000), timesOutAt: new Date(h.deadline).toISOString() };
}

export function pendingHandoffs() {
  return [...pending.keys()].map((tabId) => ({ tabId, ...handoffSummary(tabId) }));
}

async function showCard(tabId, h) {
  if (isRecording(tabId)) return; // recordings show only the page
  await sendToContent(tabId, 0, "handoff.show", { id: h.id, message: h.message }).catch(() => {});
}

function notify(tabId, h) {
  if (!settings.handoffNotifications && !isRecording(tabId)) return;
  browser.notifications
    .create(`browse-handoff-${tabId}`, {
      type: "basic",
      iconUrl: browser.runtime.getURL("icons/icon-96.png"),
      title: "An agent needs you",
      message: `${h.message}\n${h.origin} — click to open the tab, then press Continue.`,
    })
    .catch(() => {});
}

function eventData(tabId, h) {
  return { tabId, handoffId: h.id, message: h.message, url: h.url, origin: h.origin, title: h.title, session: registry.get(tabId)?.session ?? null };
}

function waitingResult(h, waitedMs) {
  return { outcome: "waiting", continued: false, waiting: true, handoffId: h.id, waitedMs, totalWaitedMs: Date.now() - h.startedAt, remainingMs: Math.max(0, h.deadline - Date.now()), origin: h.origin };
}

/**
 * Start a hand-off on the tab, or join the one already showing there, and wait up to `waitMs` for it to end.
 * A `resumeId` whose hand-off ended while nobody waited returns that ending.
 */
export async function startHandoff({ tabId, message, timeoutMs = 600_000, waitMs, resumeId }) {
  pruneUnclaimed();
  if (resumeId && unclaimed.has(resumeId)) {
    const { result } = unclaimed.get(resumeId);
    unclaimed.delete(resumeId);
    return { ...result, resumed: true };
  }
  let h = pending.get(tabId);
  let joined = false;
  if (h && (!resumeId || h.id === resumeId || !message || message === h.message)) {
    joined = true;
    if (message && message !== h.message) {
      h.message = message;
      showCard(tabId, h);
    }
  } else {
    if (h) finishHandoff(tabId, "replaced");
    const tab = await browser.tabs.get(tabId);
    let origin = "";
    try {
      origin = new URL(tab.url).origin;
    } catch {}
    const startedAt = Date.now();
    h = { id: `h${nextId++}-${startedAt.toString(36)}`, message: message || "Please finish this step, then click Continue.", origin, url: tab.url, title: tab.title, startedAt, deadline: startedAt + timeoutMs, waiters: new Set() };
    h.timer = setTimeout(() => finishHandoff(tabId, "timeout"), timeoutMs);
    pending.set(tabId, h);
    pin(tabId, "handoff", true);
    expandGroupOf(tabId).catch(() => {});
    showCard(tabId, h);
    notify(tabId, h);
    emit("handoff.start", eventData(tabId, h));
  }
  const result = await waitFor(h, waitMs);
  return joined ? { ...result, resumed: true } : result;
}

function waitFor(h, waitMs) {
  const since = Date.now();
  return new Promise((resolve) => {
    const w = { resolve, timer: null };
    if (waitMs > 0) {
      w.timer = setTimeout(() => {
        h.waiters.delete(w);
        resolve(waitingResult(h, Date.now() - since));
      }, waitMs);
    }
    h.waiters.add(w);
  });
}

export function finishHandoff(tabId, outcome) {
  const h = pending.get(tabId);
  if (!h) return false;
  clearTimeout(h.timer);
  pending.delete(tabId);
  pin(tabId, "handoff", false);
  browser.notifications.clear(`browse-handoff-${tabId}`).catch(() => {});
  sendToContent(tabId, 0, "handoff.hide", {}, { inject: false }).catch(() => {});
  const result = { outcome, continued: outcome === "continued", handoffId: h.id, waitedMs: Date.now() - h.startedAt, origin: h.origin };
  if (h.waiters.size) {
    for (const w of h.waiters) {
      clearTimeout(w.timer);
      w.resolve(result);
    }
  } else if (outcome !== "replaced") {
    unclaimed.set(h.id, { result, finishedAt: Date.now() });
  }
  emit("handoff.end", { ...eventData(tabId, h), outcome, waitedMs: result.waitedMs });
  return true;
}

function pruneUnclaimed() {
  const cutoff = Date.now() - UNCLAIMED_MS;
  for (const [id, u] of unclaimed) if (u.finishedAt < cutoff) unclaimed.delete(id);
}

/** Bring a tab that waits on the user to the front (the newest one when no tab is given). */
export async function focusHandoff(tabId) {
  let id = tabId != null ? Number(tabId) : null;
  if (id == null) id = [...pending.entries()].sort((a, b) => b[1].startedAt - a[1].startedAt)[0]?.[0] ?? null;
  if (id == null || !pending.has(id)) {
    const e = new Error(id == null ? "No tab is waiting on you." : `Tab ${id} isn't waiting on you.`);
    e.code = "no_handoff";
    throw e;
  }
  const tab = await browser.tabs.update(id, { active: true });
  await browser.windows.update(tab.windowId, { focused: true }).catch(() => {});
  return { tabId: id, url: tab.url, title: tab.title, handoff: handoffSummary(id) };
}

// The card re-appears after the page navigates (a login flow usually does).
browser.webNavigation.onCompleted.addListener(({ tabId, frameId }) => {
  if (frameId !== 0) return;
  const h = pending.get(tabId);
  if (h) showCard(tabId, h);
});

browser.tabs.onRemoved.addListener((tabId) => finishHandoff(tabId, "tab_closed"));

browser.notifications.onClicked.addListener(async (notificationId) => {
  const m = notificationId.match(/^browse-handoff-(\d+)$/);
  if (!m) return;
  await focusHandoff(Number(m[1])).catch(() => {});
});

browser.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== "handoff-continue" || !sender.tab) return;
  const h = pending.get(sender.tab.id);
  if (h && h.id === msg.id && registry.has(sender.tab.id)) finishHandoff(sender.tab.id, "continued");
});
