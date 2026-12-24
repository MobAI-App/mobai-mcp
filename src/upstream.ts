/**
 * How mobai-mcp reaches the host's MCP endpoint: a fetch over node:http with
 * no body or header timeout (a quiet stream and a long tool call are normal;
 * Node's own fetch ends a response quiet for five minutes), and the reading
 * of the event stream a call's answer comes in.
 */

import * as http from "node:http";
import * as https from "node:https";
import type * as net from "node:net";

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

/**
 * How long a pooled connection may wait for its next request. The host closes
 * a connection idle for 120 s, and a request sent on one it is closing fails
 * as a reset, which for a call reads as "result unknown" though the call was
 * never sent. Closing our end well before that keeps such a socket out of use.
 */
export const POOLED_IDLE_MS = 30_000;

/** pooled makes agent end a connection that waited POOLED_IDLE_MS in its pool. */
function pooled<A extends http.Agent>(agent: A): A {
  // Node's types say void. Node returns whether the socket is kept.
  const keep = agent.keepSocketAlive.bind(agent) as unknown as (socket: net.Socket) => boolean;
  const reuse = agent.reuseSocket.bind(agent);
  // Node's agent destroys a pooled socket whose timeout fires. A socket taken
  // for a request has no timeout, so a quiet stream or a long call is never cut.
  (agent as unknown as { keepSocketAlive: (socket: net.Socket) => boolean }).keepSocketAlive = (socket) => {
    const kept = keep(socket);
    if (kept) socket.setTimeout(POOLED_IDLE_MS);
    return kept;
  };
  agent.reuseSocket = (socket, req) => {
    (socket as net.Socket).setTimeout(0);
    reuse(socket, req);
  };
  return agent;
}

export const httpAgent = pooled(new http.Agent({ keepAlive: true }));
const httpsAgent = pooled(new https.Agent({ keepAlive: true }));

/** closeConnections closes the pooled connections, which keep Node running. */
export function closeConnections(): void {
  httpAgent.destroy();
  httpsAgent.destroy();
}

/**
 * nodeFetch is fetch over node:http and node:https, without timeouts. It
 * follows no redirects. Errors look like fetch's: a TypeError with the cause.
 * An error has stale set when the request went on a pooled connection that
 * was reset before any answer: the host had closed it (it stopped), or it
 * read the request and then died. Only the caller knows whether sending it
 * again is safe.
 */
export function nodeFetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
  const u = new URL(url);
  const secure = u.protocol === "https:";
  const signal = init.signal ?? undefined;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const req = (secure ? https : http).request(
      u,
      {
        method: init.method ?? "GET",
        headers: Object.fromEntries(new Headers(init.headers)),
        agent: secure ? httpsAgent : httpAgent,
      },
      (res) => {
        const headers = new Headers();
        for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
        const status = res.statusCode ?? 502;
        const empty = status === 204 || status === 304 || init.method === "HEAD";
        if (empty) res.resume();
        const body = empty ? null : webBody(res);
        resolve(new Response(body, { status, statusText: res.statusMessage, headers }));
      }
    );
    const onAbort = () => req.destroy(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("close", () => signal?.removeEventListener("abort", onAbort));
    req.on("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      // The error ends a request whose answer has not begun (resolve was not called).
      const stale = req.reusedSocket && (code === "ECONNRESET" || code === "EPIPE");
      reject(Object.assign(new TypeError("fetch failed"), { cause: err, stale }));
    });
    if (init.body == null) req.end();
    else req.end(typeof init.body === "string" ? init.body : Buffer.from(init.body as ArrayBuffer));
  });
}

/**
 * webBody is a response body as a web stream. Not Readable.toWeb: on Node
 * 18.15 it throws from an event handler, and so ends the process, when a
 * response closes after it ended.
 */
function webBody(res: http.IncomingMessage): ReadableStream<Uint8Array> {
  let settled = false;
  return new ReadableStream<Uint8Array>({
    start(ctrl) {
      res.on("data", (chunk: Buffer) => {
        if (settled) return;
        ctrl.enqueue(Uint8Array.from(chunk));
        if ((ctrl.desiredSize ?? 1) <= 0) res.pause();
      });
      res.on("end", () => {
        if (settled) return;
        settled = true;
        ctrl.close();
      });
      res.on("error", (err) => {
        if (settled) return;
        settled = true;
        ctrl.error(err);
      });
      // Closed before its end: the connection broke.
      res.on("close", () => {
        if (settled) return;
        settled = true;
        ctrl.error(Object.assign(new Error("the connection closed before the response ended"), { code: "ECONNRESET" }));
      });
    },
    pull() {
      res.resume();
    },
    cancel() {
      settled = true;
      res.destroy();
    },
  });
}

/** SSEEvents splits event stream text into whole events. */
export class SSEEvents {
  private text = "";

  /** push adds text and returns the events it completed, each without its blank line. */
  push(chunk: string): string[] {
    this.text += chunk.replace(/\r\n?/g, "\n");
    const parts = this.text.split("\n\n");
    this.text = parts.pop() ?? "";
    return parts.filter((p) => p.trim() !== "");
  }
}

/** eventData is the data of one event, "" when it has none. */
export function eventData(event: string): string {
  return event
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).replace(/^ /, ""))
    .join("\n");
}
