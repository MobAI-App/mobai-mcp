import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { howToUpdate, UpdateNote } from "../dist/update.js";

const HOUR = 60 * 60 * 1000;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "mobai-update-"));

// A copy of mobai-mcp at version in root's node_modules.
function install(root, version, project = false) {
  const dir = path.join(root, "node_modules", "mobai-mcp");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version }));
  if (project) fs.writeFileSync(path.join(root, "package.json"), "{}");
  return dir;
}

// Notes that share file, with a clock and a registry the test sets.
function notes(file, world, opts = {}) {
  return new UpdateNote({
    version: "4.4.3",
    dir: "/nowhere",
    file,
    env: {},
    now: () => world.now,
    latest: async () => {
      world.checks++;
      if (world.offline) throw new Error("offline");
      return world.latest;
    },
    ...opts,
  });
}
const settle = () => new Promise((r) => setTimeout(r, 5));

test("the first call only starts the check, the next one tells, once a day for every mobai-mcp here", async () => {
  const file = path.join(tmp(), "deep", "mcp-update.json");
  const world = { now: 1000 * HOUR, latest: "4.5.0", checks: 0 };
  const a = notes(file, world);
  const b = notes(file, world);
  assert.equal(a.take(), "");
  await settle();
  assert.equal(b.take(), "mobai-mcp 4.5.0 is available, this session runs 4.4.3.");
  assert.equal(a.take(), "");
  assert.equal(b.take(), "");
  assert.equal(world.checks, 1);
  world.now += 25 * HOUR;
  assert.match(a.take(), /4\.5\.0 is available/);
  await settle();
  assert.equal(world.checks, 2);
});

test("the current version, or a newer one than published, is told nothing", async () => {
  for (const latest of ["4.4.3", "4.4.2"]) {
    const n = notes(path.join(tmp(), "u.json"), { now: 1000 * HOUR, latest, checks: 0 });
    n.take();
    await settle();
    assert.equal(n.take(), "");
  }
});

test("offline, the registry is asked again only after an hour", async () => {
  const world = { now: 1000 * HOUR, latest: "4.5.0", checks: 0, offline: true };
  const n = notes(path.join(tmp(), "u.json"), world);
  for (let i = 0; i < 3; i++) {
    assert.equal(n.take(), "");
    await settle();
  }
  assert.equal(world.checks, 1);
  world.now += HOUR;
  n.take();
  assert.equal(world.checks, 2);
});

test("with no file to write, one process still tells once", async () => {
  const blocked = path.join(tmp(), "file");
  fs.writeFileSync(blocked, "");
  const world = { now: 1000 * HOUR, latest: "4.5.0", checks: 0 };
  const n = notes(path.join(blocked, "u.json"), world);
  n.take();
  await settle();
  assert.match(n.take(), /4\.5\.0/);
  assert.equal(n.take(), "");
  assert.equal(world.checks, 1);
});

test("a damaged file counts as none", async () => {
  const file = path.join(tmp(), "u.json");
  fs.writeFileSync(file, "{half");
  const n = notes(file, { now: 1000 * HOUR, latest: "4.5.0", checks: 0 });
  assert.equal(n.take(), "");
  await settle();
  assert.match(n.take(), /4\.5\.0/);
});

test("a version pinned in the npx command is told nothing", async () => {
  const dir = install(path.join(tmp(), "_npx", "0123456789abcdef"), "4.4.3", true);
  const n = notes(path.join(tmp(), "u.json"), { now: 1000 * HOUR, latest: "4.5.0", checks: 0 }, { dir });
  n.take();
  await settle();
  assert.equal(n.take(), "");
});

test("only a plain version from the file reaches the agent", () => {
  const file = path.join(tmp(), "u.json");
  const world = { now: 1000 * HOUR, latest: "4.5.0", checks: 0 };
  for (const latest of ["9.9.9 and more text", 9, { a: 1 }]) {
    fs.writeFileSync(file, JSON.stringify({ checkedAt: world.now, latest }));
    assert.equal(notes(file, world).take(), "");
  }
});

test("MOBAI_SKIP_UPDATE_CHECK and CI ask nothing and tell nothing", async () => {
  for (const env of [{ MOBAI_SKIP_UPDATE_CHECK: "1" }, { CI: "true" }]) {
    const world = { now: 1000 * HOUR, latest: "4.5.0", checks: 0 };
    const n = notes(path.join(tmp(), "u.json"), world, { env });
    n.take();
    await settle();
    assert.equal(n.take(), "");
    assert.equal(world.checks, 0);
  }
});

test("how a copy is updated follows where it is installed", () => {
  const again = "the user reconnects this MCP server or restarts the agent session.";
  const restart = `npx gets the latest version each time this server starts, so it updates when ${again}`;
  const global = `\`npm install -g mobai-mcp@latest\` updates it, and the new version runs once ${again}`;
  // The folders npx makes for `npx mobai-mcp`, `npx mobai-mcp@latest` and `npx mobai-mcp@4.4.3`.
  const npx = (hash) => install(path.join(tmp(), "_npx", hash), "4.4.3", true);
  assert.equal(howToUpdate(npx("f216a0c66986d768"), "4.5.0"), restart);
  assert.equal(howToUpdate(npx("56d0f918da519ede"), "4.5.0"), restart);
  assert.equal(howToUpdate(npx("0123456789abcdef"), "4.5.0"), null);

  assert.equal(howToUpdate(install(path.join(tmp(), "lib"), "4.4.3"), "4.5.0"), global);
  assert.equal(howToUpdate(install(path.join(tmp(), "lib"), "4.5.0"), "4.5.0"), `It is installed already, and runs once ${again}`);
  assert.equal(howToUpdate(install(tmp(), "4.4.3", true), "4.5.0"), "");
  assert.equal(howToUpdate(install(path.join(tmp(), ".pnpm", "mobai-mcp@4.4.3"), "4.4.3"), "4.5.0"), "");
  assert.equal(howToUpdate(tmp(), "4.5.0"), "");
});
