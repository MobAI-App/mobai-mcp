/**
 * The note that a newer mobai-mcp is out. Once a day the npm registry is
 * asked for the latest version, in the background, and once a day per
 * computer the agent hears of a newer one, as a line added to a call's
 * result (pipe.ts). It states facts: the versions, and how this copy is
 * updated. Nothing is installed or stopped from here. A background host
 * whose binary an update replaced ends by itself once nothing runs on it.
 *
 * MOBAI_SKIP_UPDATE_CHECK or CI (any value) turns it off, as in the mobai CLI.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const PACKAGE = "mobai-mcp";
const LATEST_URL = `https://registry.npmjs.org/${PACKAGE}/latest`;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A check that failed (offline, a proxy) is tried again after this. */
const RETRY_MS = 60 * 60 * 1000;

/** What the file shared by every mobai-mcp on this computer keeps. */
interface Saved {
  /** When the registry last answered, and with which version. */
  checkedAt?: number;
  latest?: string;
  /** When an agent was last told. */
  notedAt?: number;
}

export interface UpdateOptions {
  /** The version this process runs. */
  version: string;
  /** This package's folder on disk. */
  dir: string;
  /** The file the last check and note are kept in. */
  file?: string;
  env?: NodeJS.ProcessEnv;
  /** Answers the latest published version. */
  latest?: () => Promise<string>;
  now?: () => number;
}

export class UpdateNote {
  private readonly file: string;
  private readonly off: boolean;
  private readonly latest: () => Promise<string>;
  private readonly now: () => number;
  /** This process's own record, for a computer where the file cannot be written. */
  private mine: Saved = {};
  private triedAt = 0;

  constructor(private readonly o: UpdateOptions) {
    const env = o.env ?? process.env;
    this.file = o.file ?? path.join(cacheDir(env), "mobai", "mcp-update.json");
    this.off = Boolean(env.MOBAI_SKIP_UPDATE_CHECK || env.CI);
    this.latest = o.latest ?? fetchLatest;
    this.now = o.now ?? Date.now;
  }

  /**
   * take answers the note to add to the result going to the agent now, ""
   * for none, and counts it as given. It never waits: a check that is due
   * runs in the background, and its answer counts from the next call.
   */
  take(): string {
    if (this.off) return "";
    const s = this.read();
    if (!this.recent(s.checkedAt, DAY_MS)) this.check();
    if (!isOlder(this.o.version, s.latest) || this.recent(s.notedAt, DAY_MS)) return "";
    const how = howToUpdate(this.o.dir, s.latest!);
    if (how === null) return "";
    this.save({ notedAt: this.now() });
    return `${PACKAGE} ${s.latest} is available, this session runs ${this.o.version}.${how ? " " + how : ""}`;
  }

  private check(): void {
    if (this.recent(this.triedAt, RETRY_MS)) return;
    this.triedAt = this.now();
    this.latest()
      .then((latest) => this.save({ checkedAt: this.now(), latest }))
      .catch(() => {});
  }

  /** recent reports whether at is less than ms ago. A time ahead of the clock is not. */
  private recent(at: number | undefined, ms: number): boolean {
    const ago = this.now() - (at ?? 0);
    return ago >= 0 && ago < ms;
  }

  private read(): Saved {
    let file: Saved = {};
    try {
      const v = JSON.parse(fs.readFileSync(this.file, "utf8")) as Saved | null;
      if (v && typeof v === "object") file = v;
    } catch {
      // None yet, or not readable: this process's own record is used.
    }
    const newer = (file.checkedAt ?? 0) >= (this.mine.checkedAt ?? 0) ? file : this.mine;
    return {
      checkedAt: newer.checkedAt,
      // It goes into text the agent reads: a version and nothing else.
      latest: isVersion(newer.latest) ? newer.latest : undefined,
      notedAt: Math.max(file.notedAt ?? 0, this.mine.notedAt ?? 0),
    };
  }

  private save(change: Saved): void {
    this.mine = { ...this.read(), ...change };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.mine));
    } catch {
      // Kept in this process only.
    }
  }
}

/**
 * howToUpdate says how the copy of mobai-mcp in dir becomes version latest,
 * "" when that cannot be told from where it is (a project's dependency,
 * another package manager), null when the npx command names its version: the
 * user chose it.
 */
export function howToUpdate(dir: string, latest: string): string | null {
  // Only the user can start this server again, in the app their agent runs
  // in. How differs per app, and the agent knows its own.
  const again = "the user reconnects this MCP server or restarts the agent session";
  // Updated on disk since this process started.
  const onDisk = packageVersion(dir);
  if (onDisk && !isOlder(onDisk, latest)) return `It is installed already, and runs once ${again}.`;

  const modules = path.dirname(dir);
  if (path.basename(modules) !== "node_modules") return "";
  const root = path.dirname(modules);
  if (path.basename(path.dirname(root)) === "_npx") {
    // npx reads the latest version at every start, unless its command names one.
    if (!NPX_UNPINNED.includes(path.basename(root))) return null;
    return `npx gets the latest version each time this server starts, so it updates when ${again}.`;
  }
  // npm's global folder has no package.json. A project's has, and so have
  // yarn's and bun's global ones. pnpm keeps its packages under .pnpm.
  if (fs.existsSync(path.join(root, "package.json")) || dir.split(path.sep).includes(".pnpm")) return "";
  return `\`npm install -g ${PACKAGE}@latest\` updates it, and the new version runs once ${again}.`;
}

/** npx keeps a package in a folder named after a hash of what its command asked for. */
const NPX_UNPINNED = [PACKAGE, `${PACKAGE}@latest`].map((spec) => createHash("sha512").update(spec).digest("hex").slice(0, 16));

/** packageVersion is the version in dir's package.json, "" when it cannot be read. */
export function packageVersion(dir: string): string {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version ?? "");
  } catch {
    return "";
  }
}

/** isVersion reports whether v is a plain x.y.z version. */
function isVersion(v: unknown): v is string {
  return typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v);
}

/** isOlder reports whether version a is older than b. Versions that are not x.y.z numbers are never older. */
export function isOlder(a: string | undefined, b: string | undefined): boolean {
  const parse = (v: string | undefined) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v?.trim() ?? "");
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] < y[i];
  }
  return false;
}

/** cacheDir is where this system keeps caches, the same place the mobai CLI keeps its own update check. */
function cacheDir(env: NodeJS.ProcessEnv): string {
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Caches");
  if (process.platform === "win32") return env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
}

async function fetchLatest(): Promise<string> {
  const res = await fetch(LATEST_URL, {
    headers: { accept: "application/json", "user-agent": "mobai-mcp-update-check" },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`HTTP ${res.status}`);
  }
  const { version } = (await res.json()) as { version?: unknown };
  if (!isVersion(version)) throw new Error("no version in the answer");
  return version;
}
