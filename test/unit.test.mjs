import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import readline from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { snapshotDiff } from "../src/browser.mjs";
import { totp, normalizeOrigin } from "../src/secrets.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("snapshotDiff reports added and removed lines, ignoring the viewport line", () => {
  const a = "Page: x\nURL: u\nViewport: 1x1, scrolled 0\n\n- button \"A\" [ref=e1]\n- text: \"old\"";
  const b = "Page: x\nURL: u\nViewport: 1x1, scrolled 50\n\n- button \"A\" [ref=e1]\n- text: \"new\"";
  assert.equal(snapshotDiff(a, b), '+ - text: "new"\n- - text: "old"');
  assert.equal(snapshotDiff(a, a), "No changes.");
  assert.equal(snapshotDiff(null, a), null);
});

test("totp matches RFC 6238 (SHA-1) test vectors", () => {
  // Seed "12345678901234567890" in base32.
  const seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  assert.equal(totp(seed, { now: 59_000, digits: 8 }), "94287082");
  assert.equal(totp(seed, { now: 1111111109_000, digits: 8 }), "07081804");
  assert.equal(totp(seed, { now: 1234567890_000, digits: 8 }), "89005924");
  assert.equal(totp(`otpauth://totp/x?secret=${seed}`, { now: 59_000 }), "287082");
});

test("normalizeOrigin", () => {
  assert.equal(normalizeOrigin("example.com"), "https://example.com");
  assert.equal(normalizeOrigin("http://localhost:3000/login"), "http://localhost:3000");
  assert.equal(normalizeOrigin("*.Example.com"), "*.example.com");
});

test("allowlist pattern matching", async () => {
  // The background modules register listeners on import; stub the whole browser global.
  const stub = () => new Proxy(function () {}, { get: (_, k) => (k === "then" ? undefined : stub()), apply: () => Promise.resolve({}) });
  globalThis.browser = stub();
  const { matchesPattern } = await import("../extension/background/policy.js");
  assert.ok(matchesPattern("https://example.com/a", "example.com"));
  assert.ok(!matchesPattern("https://evil.com/?example.com", "example.com"));
  assert.ok(!matchesPattern("https://sub.example.com/", "example.com"));
  assert.ok(matchesPattern("https://sub.example.com/", "*.example.com"));
  assert.ok(matchesPattern("https://example.com/", "*.example.com"));
  assert.ok(!matchesPattern("https://example.com.evil.net/", "*.example.com"));
  assert.ok(matchesPattern("http://localhost:3000/x", "http://localhost:3000"));
  assert.ok(!matchesPattern("http://localhost:4000/x", "http://localhost:3000"));
  assert.ok(!matchesPattern("http://example.com/", "https://example.com"));
  assert.ok(!matchesPattern("file:///etc/passwd", "example.com"));
});

test("MCP server answers initialize and lists its tools", async () => {
  const child = spawn(process.execPath, [path.join(root, "src/cli.mjs"), "mcp"], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, BROWSE_FIREFOX_NO_LAUNCH: "1" } });
  const rl = readline.createInterface({ input: child.stdout });
  const replies = new Map();
  const waiters = new Map();
  rl.on("line", (l) => {
    const m = JSON.parse(l);
    if (waiters.has(m.id)) waiters.get(m.id)(m);
    else replies.set(m.id, m);
  });
  const call = (id, method, params) =>
    new Promise((resolve) => {
      waiters.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  try {
    const init = await call(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.equal(init.result.serverInfo.name, "browse-firefox");
    const list = await call(2, "tools/list", {});
    const names = list.result.tools.map((t) => t.name);
    for (const n of ["navigate", "snapshot", "click", "fill", "execute", "handoff", "network", "recording", "screenshot"]) assert.ok(names.includes(n), n);
    for (const t of list.result.tools) assert.equal(t.inputSchema.type, "object");
    const unknown = await call(3, "tools/call", { name: "nope", arguments: {} });
    assert.ok(unknown.error);
  } finally {
    child.kill();
  }
});

test("mcp --tools picks the tool surface", async () => {
  const { toolsFor } = await import("../src/mcp.mjs");
  const all = toolsFor("all").map((t) => t.name);
  assert.ok(all.includes("execute") && all.includes("click") && all.includes("upload"));
  assert.ok(!toolsFor("plain").some((t) => t.name === "execute"));
  assert.deepEqual(toolsFor("execute").map((t) => t.name).sort(), ["execute", "handoff", "settings", "status", "tabs"]);
  assert.throws(() => toolsFor("some"), /plain, execute or all/);
});

test("loadFiles reads paths and inline files, and refuses what native messaging can't carry", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const { loadFiles } = await import("../src/browser.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bfx-unit-"));
  const file = path.join(dir, "note.txt");
  fs.writeFileSync(file, "hello");
  const [disk, inline] = loadFiles([file, { name: "a.png", base64: "data:image/png;base64,iVBO Rw==" }]);
  assert.deepEqual([disk.name, disk.mimeType, Buffer.from(disk.base64, "base64").toString()], ["note.txt", "text/plain", "hello"]);
  assert.deepEqual([inline.mimeType, inline.base64], ["image/png", "iVBORw=="]);
  assert.throws(() => loadFiles(path.join(dir, "missing.txt")), /no such file/);
  fs.writeFileSync(path.join(dir, "big.bin"), Buffer.alloc(800 * 1024));
  assert.throws(() => loadFiles(path.join(dir, "big.bin")), /limited to/);
});

test("hooks get the event on stdin and as BROWSE_* variables", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const { runHook, hooksFor } = await import("../src/hooks.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bfx-hook-"));
  const out = path.join(dir, "out");
  const data = { tabId: 7, handoffId: "h1", message: 'Sign in "now"; $(touch pwned)', origin: "https://example.com" };
  const r = await runHook({ command: `cat > "${out}.json"; printf '%s|%s|%s' "$BROWSE_EVENT" "$BROWSE_TAB_ID" "$BROWSE_HANDOFF_MESSAGE" > "${out}.env"` }, "handoff.start", data);
  assert.equal(r.ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(`${out}.json`, "utf8")), { event: "handoff.start", ...data });
  assert.equal(fs.readFileSync(`${out}.env`, "utf8"), `handoff.start|7|${data.message}`);
  assert.ok(!fs.existsSync(path.join(os.homedir(), "pwned")));
  const slow = await runHook({ command: "sleep 5", timeoutSeconds: 1 }, "handoff.start", {});
  assert.equal(slow.ok, false);
  assert.equal(slow.signal, "SIGKILL");
  const hooks = { "handoff.start": [{ command: "a" }], "*": [{ command: "b" }] };
  assert.deepEqual(hooksFor("handoff.start", hooks).map((h) => h.command), ["a", "b"]);
  assert.deepEqual(hooksFor("tab.lent", hooks).map((h) => h.command), ["b"]);
});

test("the macOS notify hook passes agent text as data, never as AppleScript or shell", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const { execFileSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bfx-notify-"));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  // Stand-ins that record what they were given.
  fs.writeFileSync(path.join(bin, "osascript"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/osascript.args"\ncat > "${dir}/osascript.src"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "afplay"), `#!/bin/sh\nprintf '%s' "$1" > "${dir}/afplay.args"\n`, { mode: 0o755 });
  const message = 'Sign in" & (do shell script "touch /tmp/bfx-pwned") & "';
  execFileSync("/bin/sh", [path.join(root, "hooks/notify-macos.sh")], {
    env: { PATH: `${bin}:/usr/bin:/bin`, BROWSE_EVENT: "handoff.start", BROWSE_HANDOFF_MESSAGE: message, BROWSE_ORIGIN: "https://example.com", BROWSE_TAB_ID: "12", BROWSE_HOOK_SOUND: `${dir}/ding.aiff` },
  });
  fs.writeFileSync(`${dir}/ding.aiff`, "");
  execFileSync("/bin/sh", [path.join(root, "hooks/notify-macos.sh")], {
    env: { PATH: `${bin}:/usr/bin:/bin`, BROWSE_EVENT: "handoff.start", BROWSE_HANDOFF_MESSAGE: message, BROWSE_TAB_ID: "12", BROWSE_HOOK_SOUND: `${dir}/ding.aiff` },
  });
  const args = fs.readFileSync(`${dir}/osascript.args`, "utf8").split("\n");
  assert.equal(args[0], "-");
  assert.equal(args[3], message, "message is an argument");
  assert.ok(!fs.readFileSync(`${dir}/osascript.src`, "utf8").includes("touch"), "message never enters the script source");
  assert.equal(fs.readFileSync(`${dir}/afplay.args`, "utf8"), `${dir}/ding.aiff`);
  assert.ok(!fs.existsSync("/tmp/bfx-pwned"));
  // Other events are ignored.
  fs.rmSync(`${dir}/osascript.args`);
  execFileSync("/bin/sh", [path.join(root, "hooks/notify-macos.sh")], { env: { PATH: `${bin}:/usr/bin:/bin`, BROWSE_EVENT: "tab.lent" } });
  assert.ok(!fs.existsSync(`${dir}/osascript.args`));
});
