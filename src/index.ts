#!/usr/bin/env node
/**
 * MobAI MCP server (stdio).
 *
 * A pipe to the MobAI host's own MCP server: the desktop app's, or when the
 * app is not running, a headless host (mobai serve) this starts from the
 * @mobai-app/cli binary it depends on. --apps pipes the Apps server
 * (/mcp/apps) instead of device control (/mcp).
 *
 * Environment, the same as the mobai CLI's:
 *   MOBAI_URL            the host. Unset: the desktop app at
 *                        http://127.0.0.1:8686, else a background host at
 *                        http://127.0.0.1:8687, started there when needed
 *   MOBAI_TOKEN          the API token of a host on another machine
 *   MOBAI_NO_AUTOSTART   any value: never start a host, only use a running one
 *   MOBAI_SKIP_UPDATE_CHECK  any value: never ask npm for a newer mobai-mcp
 */

import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { HostKeeper, hostConfig } from "./host.js";
import { Lines, Pipe } from "./pipe.js";
import { packageVersion, UpdateNote } from "./update.js";
import { closeConnections, nodeFetch } from "./upstream.js";

const log = (message: string) => process.stderr.write(`mobai-mcp: ${message}\n`);

const cfg = hostConfig();
const host = new HostKeeper(cfg, log);
// This file is dist/index.js of the package.
const dir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const update = new UpdateNote({ version: packageVersion(dir), dir });
const pipe = new Pipe({
  path: process.argv.slice(2).includes("--apps") ? "/mcp/apps" : "/mcp",
  token: cfg.token,
  ensure: () => host.ensure(),
  write: (msg) => process.stdout.write(JSON.stringify(msg) + "\n"),
  log,
  fetch: nodeFetch,
  updateNote: () => update.take(),
});

// Each line on stdin is one message, passed on as it is.
const lines = new Lines();
const utf8 = new StringDecoder("utf8");
process.stdin.on("data", (chunk: Buffer) => {
  for (const line of lines.push(utf8.write(chunk))) {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      log("skipped a line that is not JSON");
      continue;
    }
    pipe.receive(msg);
  }
});

// Ending the session with the host releases the device claims it holds.
// Nothing here may block for long or throw.
let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  pipe
    .close()
    .catch(() => {})
    .finally(() => {
      // Node ends by itself once nothing holds it. process.exit at once
      // aborts on Windows while stdin's pipe is still closing (a libuv
      // assertion), so it only backs up a handle left open.
      closeConnections();
      process.stdin.destroy();
      process.exitCode = 0;
      setTimeout(() => process.exit(0), 1000).unref();
    });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
// A closed terminal sends SIGHUP; without a handler Node exits at once and
// the claims stay until they time out.
process.on("SIGHUP", shutdown);
// stdin's end is the normal way an MCP client ends a stdio session.
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
// The agent went away mid-call: its answer has nowhere to go (EPIPE).
process.stdout.on("error", shutdown);
