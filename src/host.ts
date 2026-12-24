/**
 * The MobAI host mobai-mcp talks to: the desktop app when it runs, else a
 * headless host (`mobai serve`) started from the @mobai-app/cli binary this
 * package depends on.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

/** The desktop app's API, and a host run by hand. */
export const APP_URL = "http://127.0.0.1:8686";
/** A host started in the background, on its own port so it never holds the app's: an app started later binds its port and stops this host. */
export const BACKGROUND_URL = "http://127.0.0.1:8687";

/** Where the host is, and whether mobai-mcp may start one there. */
export interface HostConfig {
  /** MOBAI_URL without a trailing slash, "" when unset: then the app's port, else the background port. */
  url: string;
  /** MOBAI_TOKEN, sent to a host off this machine. "" for none. */
  token: string;
  /** False when MOBAI_NO_AUTOSTART is set. */
  autostart: boolean;
}

/** hostConfig reads the same environment the mobai CLI does: MOBAI_URL, MOBAI_TOKEN and MOBAI_NO_AUTOSTART. */
export function hostConfig(env: NodeJS.ProcessEnv = process.env): HostConfig {
  return {
    url: (env.MOBAI_URL?.trim() ?? "").replace(/\/+$/, ""),
    token: env.MOBAI_TOKEN?.trim() ?? "",
    autostart: !env.MOBAI_NO_AUTOSTART,
  };
}

/** The host serving now: its base URL and its health. */
export interface Host {
  base: string;
  health: Health;
}

/** What /api/v1/health says about the host. */
export interface Health {
  service?: string;
  version?: string;
  /** True for a host started by mobai serve, false for the desktop app. */
  headless?: boolean;
  pid?: number;
}

export type Probe =
  | { state: "up"; health: Health }
  /** Nothing listens at the address. */
  | { state: "down" }
  /** No answer in time. On Windows a refused connection to this machine can take seconds to say so. */
  | { state: "timeout" }
  /** Something is there that is not a MobAI host, or did not answer health. */
  | { state: "error"; error: Error };

/** probe asks base for its health. */
export async function probe(base: string, timeoutMs = 5000): Promise<Probe> {
  try {
    const res = await fetch(`${base}/api/v1/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { state: "error", error: new Error(`Its health check answered HTTP ${res.status}.`) };
    const health = (await res.json().catch(() => ({}))) as Health;
    if (health.service !== "mobai") return { state: "error", error: new Error("Something else answers there, not MobAI.") };
    return { state: "up", health };
  } catch (err) {
    if (nothingListening(err)) return { state: "down" };
    if ((err as Error)?.name === "TimeoutError") return { state: "timeout" };
    return { state: "error", error: err instanceof Error ? err : new Error(String(err)) };
  }
}

/** nothingListening reports whether a fetch failed because nothing is bound at the address. */
export function nothingListening(err: unknown): boolean {
  const cause = (err as { cause?: { code?: unknown } } | undefined)?.cause;
  return cause?.code === "ECONNREFUSED";
}

/** isLoopback reports whether base is on this machine. A host anywhere else is never started from here. */
export function isLoopback(base: string): boolean {
  let host: string;
  try {
    host = new URL(base).hostname;
  } catch {
    return false;
  }
  return host === "localhost" || host === "[::1]" || host === "::1" || /^127\./.test(host);
}

/** The mobai binary of the @mobai-app/cli platform package installed with mobai-mcp. */
export interface Bundled {
  path: string;
  version: string;
}

/** The platforms @mobai-app/cli has a binary for, as process.platform-process.arch. */
const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "win32-x64"];

/**
 * bundledBinary finds the mobai binary npm installed for this platform: the
 * @mobai-app/cli-{os}-{arch} package next to mobai-mcp, or under
 * @mobai-app/cli when npm nested it there.
 */
export function bundledBinary(
  platform: string = process.platform,
  arch: string = process.arch,
  from: string = import.meta.url
): Bundled | { error: string } {
  const key = `${platform}-${arch}`;
  if (!PLATFORMS.includes(key)) {
    return {
      error: `MobAI has no device host for this platform (${key}). Open the MobAI app on a supported computer, or set MOBAI_URL to a MobAI host that runs elsewhere.`,
    };
  }
  const pkg = `@mobai-app/cli-${key}`;
  const req = createRequire(from);
  let manifest = "";
  try {
    manifest = req.resolve(`${pkg}/package.json`);
  } catch {
    try {
      manifest = createRequire(req.resolve("@mobai-app/cli/package.json")).resolve(`${pkg}/package.json`);
    } catch {
      // Not installed: said below.
    }
  }
  const binary = manifest ? path.join(path.dirname(manifest), "bin", platform === "win32" ? "mobai.exe" : "mobai") : "";
  if (!binary || !fs.existsSync(binary)) {
    return {
      error: `The MobAI device host for this platform (${key}) is not installed. npm installs it with mobai-mcp as ${pkg}. Reinstall mobai-mcp, or open the MobAI app.`,
    };
  }
  let version = "";
  try {
    version = String(JSON.parse(fs.readFileSync(manifest, "utf8")).version ?? "");
  } catch {
    // Only the log names it.
  }
  return { path: binary, version };
}

/** hostAddr is base's host:port, the way mobai serve --addr takes it. */
export function hostAddr(base: string): string {
  const u = new URL(base);
  return `${u.hostname}:${u.port || (u.protocol === "https:" ? "443" : "80")}`;
}

/**
 * startHost runs `mobai serve --background` at base (with no base, where
 * the CLI puts a background host: the background port, giving way to the
 * desktop app once it answers) and waits for it to
 * return. The Go side detaches the host, keeps its log, and settles a race
 * with another start for the same port.
 */
export function startHost(bin: Bundled, base: string, timeoutMs = 120_000): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = "";
    let settled = false;
    const child = spawn(bin.path, ["serve", "--background", ...(base ? ["--addr", hostAddr(base)] : [])], {
      // Never this process's stdout: it is the MCP channel.
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-4000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`The MobAI host did not start within ${Math.round(timeoutMs / 1000)} seconds.`));
    }, timeoutMs);
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Could not run the MobAI host at ${bin.path}. ${err.message}`));
    });
    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) return resolve();
      // 127 is the dynamic loader failing before mobai runs. On Linux the
      // one library it needs is libusb.
      if (process.platform === "linux" && code === 127) {
        return reject(new Error("The MobAI host needs libusb, which is not installed on this computer."));
      }
      reject(new Error(`The MobAI host did not start. ${lastLine(output) || `It exited with code ${code}.`}`));
    });
  });
}

function lastLine(text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines[lines.length - 1] ?? "";
}

/**
 * HostKeeper finds the MobAI host: at MOBAI_URL, else the desktop app's
 * port, else the background port. Nothing there: it starts the bundled one
 * (on the background port without MOBAI_URL), unless MOBAI_NO_AUTOSTART is
 * set. Whatever serves is used as it is, and no host is ever stopped from
 * here: other agents, or a build, may be running on it.
 */
export class HostKeeper {
  private pending?: Promise<Host>;

  constructor(
    private readonly cfg: HostConfig,
    private readonly log: (message: string) => void,
    private readonly bundled: () => Bundled | { error: string } = () => bundledBinary(),
    private readonly start: (bin: Bundled, base: string) => Promise<void> = startHost
  ) {}

  /** ensure answers the host serving now, starting one first if needed. Concurrent calls share one attempt. */
  ensure(): Promise<Host> {
    if (!this.pending) {
      this.pending = this.run().finally(() => {
        this.pending = undefined;
      });
    }
    return this.pending;
  }

  private async run(): Promise<Host> {
    const named = this.cfg.url !== "";
    const bases = named ? [this.cfg.url] : [APP_URL, BACKGROUND_URL];
    const base = named ? this.cfg.url : BACKGROUND_URL;
    if (!named) {
      const app = await probe(APP_URL);
      if (app.state === "up") return { base: APP_URL, health: app.health };
      // Something at the app's port that did not answer well may be the app
      // itself, slow or unwell: a background host beside it would drive the
      // same devices. One already running is used; none is started.
      if (app.state !== "down") {
        const bg = await probe(BACKGROUND_URL);
        if (bg.state === "up") return { base: BACKGROUND_URL, health: bg.health };
        const why = app.state === "error" ? app.error.message : "It did not answer in time.";
        throw new Error(`MobAI at ${APP_URL} did not answer. ${why}`);
      }
    }
    const p = await probe(base);
    if (p.state === "up") return { base, health: p.health };
    if (p.state === "error") {
      throw new Error(`MobAI at ${base} did not answer. ${p.error.message}`);
    }
    // A probe that timed out counts as nothing there. If a host was only
    // slow, the start finds it and says so, and the probe after it sees it.
    if (!this.cfg.autostart) {
      throw new Error(`Nothing is serving MobAI at ${bases.join(" or ")}. Open the MobAI app or run mobai serve, then try again.`);
    }
    if (!isLoopback(base)) {
      throw new Error(`Nothing is serving MobAI at ${base}. Start MobAI there, then try again.`);
    }
    const bin = this.bundled();
    if ("error" in bin) throw new Error(bin.error);
    this.log(`starting the MobAI host ${bin.version} at ${base}`);
    let startErr: unknown;
    try {
      // Without MOBAI_URL the CLI picks the address, and marks the host to
      // give way to the desktop app.
      await this.start(bin, named ? base : "");
    } catch (err) {
      // Another start may have won the port, which is fine. The desktop app
      // may have come up meanwhile, and the CLI starts nothing beside it.
      startErr = err;
      if (!named) {
        const app = await probe(APP_URL);
        if (app.state === "up") return { base: APP_URL, health: app.health };
      }
    }
    const after = await probe(base);
    if (after.state === "up") return { base, health: after.health };
    throw startErr instanceof Error ? startErr : new Error(`The MobAI host at ${base} did not come up.`);
  }
}
