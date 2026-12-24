import { test } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import { HostKeeper } from "../dist/host.js";

// Other agents, or a build, may be running on an older host.
test("an older host that serves is used as it is, never asked to stop", async () => {
  const asked = [];
  const server = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ service: "mobai", headless: true, version: "4.4.0" }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const keeper = new HostKeeper(
      { url: base, token: "", autostart: true },
      () => {},
      () => ({ path: "/bin/mobai", version: "4.4.9" }),
      async () => assert.fail("nothing should start")
    );
    assert.equal((await keeper.ensure()).base, base);
    assert.deepEqual(asked, ["GET /api/v1/health"]);
  } finally {
    server.close();
  }
});
