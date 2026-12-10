#!/usr/bin/env node
// browse-firefox: MCP server, native-messaging host, and CLI for the browse for Firefox extension.

import fs from "node:fs";
import { VERSION } from "./paths.mjs";

const [, , command, ...rest] = process.argv;

function parseFlags(args) {
  const flags = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=");
      if (v !== undefined) flags[k] = v;
      else if (args[i + 1] && !args[i + 1].startsWith("--")) flags[k] = args[++i];
      else flags[k] = true;
    } else flags._.push(a);
  }
  return flags;
}

const HELP = `browse-firefox ${VERSION} — let AI agents use your real Firefox

  install [--agents opencode,claude,codex,cursor] [--no-agents] [--no-hooks]
                       Register the native host with Firefox, add the MCP server to your agents, build the .xpi
  uninstall            Undo install (keeps secrets)
  doctor               Check the setup
  status               Firefox/extension status and agent tabs
  reload               Reload the extension from disk (after updating) and restart the relay
  mcp [--tools plain|execute|all]
                       Run the MCP server on stdio (what agents start); --tools picks the tool surface
  exec <code>|--file f Run a Playwright-style script (same as the execute tool) [--session name]
  snapshot [url]       Print a page snapshot (navigates first when a url is given)
  screenshot <out.png> [url]
  tabs                 List agent and lent tabs
  show [tabId]         Bring a tab that waits on you (a hand-off) to the front; the newest one by default
  hooks [list]         Show the hooks the relay runs on events (handoff.start, handoff.end, tab.lent, tab.returned)
  hooks init [--force] Write a starter hooks.json: a notification and a sound when an agent needs you
  hooks test [event]   Run the hooks for an event with sample data (default handoff.start)
  hooks events         Print recent events (the relay logs every event, hooks or not)
  settings get | set key=value ...
  secrets list | add <name> --origin https://site [--origin ...] [--totp] | remove <name>
  build                Zip the extension into dist/*.xpi (unsigned)
  sign                 Sign it on addons.mozilla.org as unlisted (needs AMO_JWT_ISSUER/AMO_JWT_SECRET)
  host                 Native-messaging host (Firefox starts this)
`;

async function readHidden(prompt) {
  if (!process.stdin.isTTY) {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  }
  process.stderr.write(prompt);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  let value = "";
  return new Promise((resolve) => {
    process.stdin.on("data", function onData(buf) {
      for (const ch of buf.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off("data", onData);
          process.stderr.write("\n");
          return resolve(value);
        }
        if (ch === "\u0003") process.exit(130);
        if (ch === "\u007f") value = value.slice(0, -1);
        else value += ch;
      }
    });
  });
}

async function cliSession(flags) {
  const { Session } = await import("./browser.mjs");
  return new Session(flags.session || process.env.BROWSE_FIREFOX_SESSION || "cli");
}

async function main() {
  const flags = parseFlags(rest);
  switch (command) {
    case "host":
      return (await import("./host.mjs")).runHost();
    case "mcp":
      return (await import("./mcp.mjs")).runMcp({ tools: flags.tools ?? process.env.BROWSE_FIREFOX_TOOLS });
    case "install":
      return console.log(await (await import("./install.mjs")).install(flags));
    case "uninstall":
      return console.log(await (await import("./install.mjs")).uninstall(flags));
    case "doctor":
      return console.log(await (await import("./install.mjs")).doctor());
    case "build":
      return console.log((await import("./install.mjs")).build());
    case "sign":
      return console.log(`Signed: ${(await import("./install.mjs")).sign()}`);
    case "status": {
      const { rpc, health } = await import("./client.mjs");
      const h = await health();
      if (!h?.ok) return console.log(JSON.stringify({ connected: false, hint: "Open Firefox with the extension installed; run browse-firefox doctor." }, null, 2));
      return console.log(JSON.stringify({ connected: true, relay: h, ...(await rpc("status", { session: flags.session })) }, null, 2));
    }
    case "reload": {
      // Ask the extension to reload itself from disk (after `git pull` or local edits), then wait for it.
      const { rpc, health } = await import("./client.mjs");
      const before = await health();
      if (!before?.ok) throw new Error("Firefox isn't connected, so there's nothing to reload.");
      await rpc("extension.reload", {}, { launch: false });
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 500));
        const h = await health();
        if (h?.ok && h.pid !== before.pid) return console.log(`Reloaded: extension ${h.extension}, relay ${h.version} (pid ${h.pid})`);
      }
      throw new Error("The extension didn't come back within 20s. Check about:addons.");
    }
    case "show": {
      const { rpc } = await import("./client.mjs");
      const r = await rpc("handoff.focus", { tabId: flags._[0] ?? flags.tab }, { launch: false });
      if (flags.json) return console.log(JSON.stringify(r, null, 2));
      return console.log(`Tab ${r.tabId} is in front: ${r.url}${r.handoff?.message ? `\n  waiting on you: ${r.handoff.message}` : ""}`);
    }
    case "hooks": {
      const h = await import("./hooks.mjs");
      const sub = flags._[0] || "list";
      if (sub === "init") {
        const r = h.initHooks({ force: !!flags.force });
        return console.log(r.created ? `Wrote ${r.file}${r.copied.length ? `\nScripts: ${r.copied.join(", ")}` : ""}\nTry it: browse-firefox hooks test` : `${r.file} already exists (pass --force to replace it).${r.copied.length ? `\nAdded scripts: ${r.copied.join(", ")}` : ""}`);
      }
      if (sub === "test") {
        const event = flags._[1] || "handoff.start";
        const { BIN_WRAPPER } = await import("./paths.mjs");
        const list = h.hooksFor(event);
        if (!list.length) return console.log(`No hooks for ${event} in ${h.HOOKS_FILE}. Run \`browse-firefox hooks init\` for a starter set.`);
        const results = await h.dispatchEvent(event, h.sampleEvent(event), { bin: BIN_WRAPPER });
        return console.log(JSON.stringify({ event, results }, null, 2));
      }
      if (sub === "events") {
        let lines = [];
        try {
          lines = fs.readFileSync(h.EVENTS_LOG, "utf8").trim().split("\n");
        } catch {}
        return console.log(lines.slice(-Number(flags.n || 20)).join("\n") || "No events yet.");
      }
      const cfg = h.readHooks();
      return console.log(JSON.stringify({ file: cfg.file, exists: cfg.exists, error: cfg.error, events: h.EVENTS, hooks: cfg.hooks, eventsLog: h.EVENTS_LOG }, null, 2));
    }
    case "tabs": {
      const { rpc } = await import("./client.mjs");
      return console.log(JSON.stringify(await rpc("tabs.list", { all: true }), null, 2));
    }
    case "settings": {
      const { rpc } = await import("./client.mjs");
      if (flags._[0] === "set") {
        const values = Object.fromEntries(flags._.slice(1).map((kv) => kv.split("=")));
        return console.log(JSON.stringify(await rpc("settings.set", { values }), null, 2));
      }
      return console.log(JSON.stringify(await rpc("settings.get"), null, 2));
    }
    case "exec": {
      const code = flags.file ? fs.readFileSync(flags.file, "utf8") : flags._.join(" ");
      if (!code) throw new Error("exec needs code or --file");
      const session = await cliSession(flags);
      const { createRunner } = await import("./execute.mjs");
      const { value, logs } = await createRunner(session)(code, { timeoutMs: Number(flags.timeout || 120_000) });
      for (const l of logs) console.error(l);
      if (Buffer.isBuffer(value)) {
        const out = flags.out || "execute-result.png";
        fs.writeFileSync(out, value);
        return console.log(`Wrote ${out}`);
      }
      return console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
    }
    case "snapshot": {
      const session = await cliSession(flags);
      const tabId = await session.resolveTab(null);
      if (flags._[0]) await session.call("tab.navigate", { tabId, action: "goto", url: flags._[0] });
      return console.log((await session.snapshot(tabId, 0)).text);
    }
    case "screenshot": {
      const out = flags._[0] || "screenshot.png";
      const session = await cliSession(flags);
      const tabId = await session.resolveTab(null);
      if (flags._[1]) await session.call("tab.navigate", { tabId, action: "goto", url: flags._[1] });
      const r = await session.call("screenshot", { tabId, fullPage: !!flags.full, labels: !!flags.labels });
      fs.writeFileSync(out, Buffer.from(r.dataUrl.split(",")[1], "base64"));
      return console.log(`Wrote ${out}`);
    }
    case "secrets": {
      const s = await import("./secrets.mjs");
      const sub = flags._[0];
      if (sub === "list" || !sub) return console.log(JSON.stringify(s.listSecrets(), null, 2));
      if (sub === "remove") return console.log(s.removeSecret(flags._[1]) ? `Removed ${flags._[1]}` : `No secret ${flags._[1]}`);
      if (sub === "add") {
        const name = flags._[1];
        const origins = [].concat(flags.origin || []).flatMap((o) => String(o).split(","));
        const raw = rest.filter((a, i) => rest[i - 1] === "--origin");
        const allOrigins = [...new Set([...origins, ...raw])];
        const value = await readHidden(flags.totp ? "TOTP seed (base32 or otpauth:// URL): " : "Secret value: ");
        const r = s.addSecret(name, { origins: allOrigins, kind: flags.totp ? "totp" : flags.kind || "password", value });
        return console.log(`Stored ${r.kind} "${r.name}" for ${r.origins.join(", ")}`);
      }
      throw new Error(`Unknown secrets command ${sub}`);
    }
    case "version":
    case "--version":
    case "-v":
      return console.log(VERSION);
    default:
      return console.log(HELP);
  }
}

main().catch((err) => {
  console.error(`${err.code ? `[${err.code}] ` : ""}${err.message}`);
  process.exit(1);
});
