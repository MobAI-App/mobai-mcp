// The pipe against a stand-in MobAI host that speaks MCP over streamable
// HTTP the way the host does: initialize gives a session id
// (Mcp-Session-Id), any session id is taken after it, and a call may answer
// as an event stream.

import assert from "node:assert/strict";
import * as http from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { Pipe } from "../dist/pipe.js";
import { nodeFetch } from "../dist/upstream.js";

const host = {
  sessions: new Set(),
  next: 0,
  inits: [],
  deleted: [],
  headers: [],
  appsMissing: false,
};

const handle = (req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const session = req.headers["mcp-session-id"];
    if (req.method === "DELETE") {
      host.deleted.push(session);
      host.sessions.delete(session);
      return res.writeHead(200).end();
    }
    if (host.appsMissing && req.url === "/mcp/apps") return res.writeHead(404).end("404 page not found");
    const msg = JSON.parse(body);
    host.headers.push({ method: msg.method, session, protocol: req.headers["mcp-protocol-version"] });
    if (msg.method === "initialize") {
      const id = `s${++host.next}`;
      host.sessions.add(id);
      host.inits.push(msg);
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": id });
      return res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: "2025-06-18", serverInfo: { name: "Stand-in MobAI", version: "9.9.9" }, capabilities: { tools: { listChanged: true } }, instructions: "from the host" },
        })
      );
    }
    if (!session) return res.writeHead(400).end("Bad Request: Mcp-Session-Id header must be provided");
    if (msg.id === undefined) return res.writeHead(202).end();
    if (msg.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: `tool-of-${session}` }] } }));
    }
    if (msg.method === "tools/call") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const token = msg.params?._meta?.progressToken;
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: 1 } })}\n\n`);
      if (msg.params.name === "dies") return res.end();
      return res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "done" }] } })}\n\n`);
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
  });
};
const server = http.createServer(handle);

let base = "";
before(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
  host.sessions.clear();
  host.inits = [];
  host.deleted = [];
  host.headers = [];
  host.appsMissing = false;
});

function pipe(opts = {}) {
  const out = [];
  const p = new Pipe({
    path: "/mcp",
    token: "",
    ensure: async () => ({ base, health: { service: "mobai", version: "9.9.9", pid: 1 } }),
    write: (m) => out.push(m),
    log: () => {},
    fetch: nodeFetch,
    ...opts,
  });
  return { p, out };
}

const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Agent", version: "1" } } };

async function until(out, pred, what) {
  for (let i = 0; i < 200; i++) {
    const m = out.find(pred);
    if (m) return m;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`no ${what}; the agent got ${JSON.stringify(out)}`);
}

test("the agent gets the host's own answer to initialize, and later messages go on its session", async () => {
  const { p, out } = pipe();
  p.receive(init);
  p.receive({ jsonrpc: "2.0", method: "notifications/initialized" });
  p.receive({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const ans = await until(out, (m) => m.id === 1, "initialize answer");
  assert.equal(ans.result.instructions, "from the host");
  assert.equal(ans.result.serverInfo.name, "Stand-in MobAI");
  const list = await until(out, (m) => m.id === 2, "tools/list answer");
  assert.deepEqual(list.result.tools, [{ name: "tool-of-s" + host.next }]);
  const sent = host.headers.find((h) => h.method === "tools/list");
  assert.equal(sent.session, "s" + host.next);
  assert.equal(sent.protocol, "2025-06-18");
  assert.equal(host.inits[0].params.clientInfo.name, "Agent");
});

test("a call's progress and answer reach the agent in order, with the agent's progress token", async () => {
  const { p, out } = pipe();
  p.receive(init);
  p.receive({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "slow", arguments: {}, _meta: { progressToken: "tok" } } });
  await until(out, (m) => m.id === 3, "call answer");
  const progress = out.findIndex((m) => m.method === "notifications/progress");
  assert.ok(progress >= 0 && progress < out.findIndex((m) => m.id === 3));
  assert.equal(out[progress].params.progressToken, "tok");
});

test("a message nothing received goes once more after a host is there again, on the same session", async () => {
  let ensured = 0;
  let refuse = false;
  const fetch = (url, init) => {
    if (refuse) {
      refuse = false; // the host stopped; the next one is up by the retry
      return Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }));
    }
    return nodeFetch(url, init);
  };
  const { p, out } = pipe({ fetch, ensure: async () => (ensured++, { base, health: { service: "mobai", version: "9.9.9", pid: 1 } }) });
  p.receive(init);
  await until(out, (m) => m.id === 1, "initialize answer");
  const session = "s" + host.next;
  refuse = true;
  p.receive({ jsonrpc: "2.0", id: 4, method: "tools/list" });
  const list = await until(out, (m) => m.id === 4, "tools/list answer");
  assert.deepEqual(list.result.tools, [{ name: `tool-of-${session}` }]);
  assert.equal(ensured, 2);
  assert.equal(host.inits.length, 1, "no second initialize");
  assert.ok(out.some((m) => m.method === "notifications/tools/list_changed"));
});

test("when the desktop app took over from a background host, the next message goes to the app on the same session", async () => {
  const background = http.createServer(handle);
  await new Promise((r) => background.listen(0, "127.0.0.1", r));
  let at = `http://127.0.0.1:${background.address().port}`;
  const { p, out } = pipe({ ensure: async () => ({ base: at, health: { service: "mobai", version: "9.9.9", pid: 1 } }) });
  p.receive(init);
  await until(out, (m) => m.id === 1, "initialize answer");
  const session = "s" + host.next;
  // The app stopped it: a stopping host closes its idle connections.
  await new Promise((r) => {
    background.close(r);
    background.closeAllConnections();
  });
  await new Promise((r) => setTimeout(r, 50));
  at = base; // and serves on its own port
  p.receive({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "x", arguments: {} } });
  const ans = await until(out, (m) => m.id === 8, "call answer");
  assert.equal(ans.result.isError, undefined, JSON.stringify(ans));
  assert.equal(host.headers.at(-1).session, session, "the app got the call on the agent's session");
  assert.equal(host.inits.length, 1, "no second initialize");
  assert.ok(out.some((m) => m.method === "notifications/tools/list_changed"));
  await p.close();
  assert.deepEqual(host.deleted, [session], "ending the session goes to the app");
});

test("a call the host read and then died on is never sent again", async () => {
  const calls = [];
  const dying = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const msg = JSON.parse(body);
      if (msg.method === "tools/call") {
        calls.push(msg.id);
        return setTimeout(() => req.socket.destroy(), 100); // read it, worked, died
      }
      if (msg.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "d1" });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } }));
      }
      res.writeHead(202).end();
    });
  });
  await new Promise((r) => dying.listen(0, "127.0.0.1", r));
  const at = `http://127.0.0.1:${dying.address().port}`;
  const { p, out } = pipe({ ensure: async () => ({ base: at, health: { service: "mobai", version: "9.9.9", pid: 1 } }) });
  p.receive(init);
  await until(out, (m) => m.id === 1, "initialize answer");
  p.receive({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "tap", arguments: {} } });
  const ans = await until(out, (m) => m.id === 12, "call answer");
  assert.match(ans.result.content[0].text, /result is unknown/);
  assert.deepEqual(calls, [12], "the call went once");
  await new Promise((r) => {
    dying.close(r);
    dying.closeAllConnections();
  });
});

test("a batch goes as its messages, and a line that is not a message is skipped", async () => {
  const { p, out } = pipe();
  p.receive(init);
  p.receive(null);
  p.receive([{ jsonrpc: "2.0", id: 9, method: "tools/list" }, { jsonrpc: "2.0", id: 10, method: "ping" }]);
  await until(out, (m) => m.id === 9, "tools/list answer");
  await until(out, (m) => m.id === 10, "ping answer");
});

test("nothing reaches the agent before initialize is answered, and nothing after close", async () => {
  const { p, out } = pipe();
  p.receive({ jsonrpc: "2.0", method: "notifications/initialized" });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(out.length, 0, `the agent got ${JSON.stringify(out)}`);
  p.receive(init);
  await until(out, (m) => m.id === 1, "initialize answer");
  await p.close();
  const n = out.length;
  p.receive({ jsonrpc: "2.0", id: 11, method: "tools/list" });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(out.length, n);
});

test("a call whose stream ends without its answer fails saying its result is unknown", async () => {
  const { p, out } = pipe();
  p.receive(init);
  p.receive({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "dies", arguments: {} } });
  const ans = await until(out, (m) => m.id === 5, "call answer");
  assert.equal(ans.result.isError, true);
  assert.match(ans.result.content[0].text, /result is unknown/);
});

test("a host that cannot start answers initialize with the reason", async () => {
  const { p, out } = pipe({ ensure: async () => { throw new Error("The MobAI host needs libusb, which is not installed on this computer."); } });
  p.receive(init);
  const ans = await until(out, (m) => m.id === 1, "initialize answer");
  assert.match(ans.error.message, /libusb/);
  assert.equal(host.inits.length, 0);
});

test("a host without the Apps server says to update MobAI", async () => {
  host.appsMissing = true;
  const { p, out } = pipe({ path: "/mcp/apps" });
  p.receive(init);
  const ans = await until(out, (m) => m.id === 1, "initialize answer");
  assert.match(ans.error.message, /does not serve MobAI Apps yet/);
});

test("closing ends the session, so the host releases its claims", async () => {
  const { p, out } = pipe();
  p.receive(init);
  await until(out, (m) => m.id === 1, "initialize answer");
  await p.close();
  assert.deepEqual(host.deleted, ["s" + host.next]);
});

test("the update note is added to a finished call on a headless host, and to nothing else", async () => {
  const run = async (headless) => {
    let asked = 0;
    const { p, out } = pipe({
      ensure: async () => ({ base, health: { service: "mobai", headless } }),
      updateNote: () => (++asked === 1 ? "a newer one" : ""),
    });
    p.receive(init);
    p.receive({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await until(out, (m) => m.id === 2, "tools/list answer");
    p.receive({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "dies" } });
    await until(out, (m) => m.id === 3, "failed call");
    assert.equal(asked, 0);
    p.receive({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "ok" } });
    const four = await until(out, (m) => m.id === 4, "call answer");
    p.receive({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "ok" } });
    const five = await until(out, (m) => m.id === 5, "call answer");
    assert.deepEqual(five.result.content.map((c) => c.text), ["done"]);
    return four.result.content.map((c) => c.text);
  };
  assert.deepEqual(await run(true), ["done", "a newer one"]);
  assert.deepEqual(await run(false), ["done"]);
});

test("a call keeps its answer when the update note fails", async () => {
  const { p, out } = pipe({
    ensure: async () => ({ base, health: { service: "mobai", headless: true } }),
    updateNote: () => {
      throw new Error("no note");
    },
  });
  p.receive(init);
  p.receive({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ok" } });
  const m = await until(out, (m) => m.id === 2, "call answer");
  assert.deepEqual(m.result.content.map((c) => c.text), ["done"]);
});
