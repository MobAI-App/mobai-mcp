/**
 * The pipe between the agent's stdio and the MobAI host's own MCP endpoint
 * (streamable HTTP at /mcp, or /mcp/apps). Every message the agent sends is
 * posted to the host as it is, and every message the host answers with goes
 * back as it is: the host is the MCP server, this only carries its messages.
 * The one thing it adds is a line in a call's result, once a day, when a
 * newer mobai-mcp is out (update.ts), and never while the desktop app serves.
 *
 * It keeps the host's address and the session id the host gave, and
 * nothing about the tools. The host takes any session id it is sent (MCP is
 * moving to stateless sessions), so when the desktop app took over from a
 * background host, the next message goes to the app on the same session,
 * and ending it releases what the agent claimed there.
 */

import type { Host } from "./host.js";
import { eventData, SSEEvents, type FetchLike } from "./upstream.js";

/** A JSON-RPC message, as the agent and the host send it. */
export type Message = {
  jsonrpc: "2.0";
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

export interface PipeOptions {
  /** The MCP endpoint, /mcp or /mcp/apps. */
  path: string;
  /** MOBAI_TOKEN for a host on another machine, "" for none. */
  token: string;
  /** Answers the host serving now, starting one when none does. */
  ensure: () => Promise<Host>;
  /** Sends a message to the agent. */
  write: (msg: Message) => void;
  log: (message: string) => void;
  fetch: FetchLike;
  /** The note that a newer mobai-mcp is out, "" for none. Asked only when a result takes it. */
  updateNote?: () => string;
}

/** JSON-RPC's internal error, for what goes wrong between the agent and the host. */
const INTERNAL_ERROR = -32603;

export class Pipe {
  /** The host's base URL: the desktop app's, or a background host's when no app runs. */
  private base = "";
  /** True while the host is a headless one: the desktop app updates itself. */
  private headless = false;
  private session = "";
  private protocol = "";
  /** Resolves once the agent's initialize was answered: nothing else goes before it. */
  private opened?: Promise<void>;
  /** A host being looked for again, shared by the messages that found none. */
  private restarting?: Promise<unknown>;
  private closed = false;

  constructor(private readonly o: PipeOptions) {}

  /** receive takes one message from the agent, or a batch of them. */
  receive(msg: unknown): void {
    if (Array.isArray(msg)) {
      for (const m of msg) this.receive(m);
      return;
    }
    if (typeof msg !== "object" || msg === null) {
      this.o.log("skipped a line that is not a JSON-RPC message");
      return;
    }
    const m = msg as Message;
    if (m.method === "initialize" && m.id !== undefined) {
      this.opened = this.open(m);
      // The agent was answered with the reason; nothing else waits on it.
      this.opened.catch((err) => this.o.log(errorText(err)));
      return;
    }
    const send = async () => {
      await this.opened?.catch(() => {});
      await this.forward(m);
    };
    send().catch((err) => this.o.log(errorText(err)));
  }

  /** open sends the agent's initialize to the host, starting a host first when none runs, and answers the agent with the host's answer. */
  private async open(msg: Message): Promise<void> {
    let host: Host;
    try {
      host = await this.o.ensure();
    } catch (err) {
      this.answerError(msg, errorText(err));
      throw err;
    }
    this.use(host);
    const res = await this.post(msg);
    if (res.kind !== "ok") {
      const text =
        res.kind === "status" && res.status === 404
          ? `MobAI ${host.health.version ?? ""} at ${this.base} does not serve ${this.o.path === "/mcp/apps" ? "MobAI Apps" : `MCP at ${this.o.path}`} yet. Update MobAI, then try again.`
          : this.failure(res);
      this.answerError(msg, text.replace(/\s+/g, " "));
      throw new Error(text);
    }
    this.session = res.session;
    const result = res.messages.find((m) => m.result !== undefined)?.result as { protocolVersion?: string } | undefined;
    if (result?.protocolVersion) this.protocol = result.protocolVersion;
    this.pass(msg, res);
  }

  /**
   * forward sends one message to the host and the answers to the agent. A
   * message nothing received (no host listens: it stopped, or the desktop
   * app took over from a background host) is sent once more to the host
   * serving then, on the same session. One the host may have seen is never
   * sent again: its call fails saying the result is unknown.
   */
  private async forward(msg: Message): Promise<void> {
    if (this.closed) return;
    for (let attempt = 0; ; attempt++) {
      const res: Result = this.base ? await this.post(msg) : { kind: "unreached" };
      if (res.kind === "ok") {
        this.pass(msg, res);
        return;
      }
      if (attempt === 0 && res.kind === "unreached") {
        try {
          await this.restart();
        } catch (err) {
          this.answerError(msg, errorText(err));
          return;
        }
        continue;
      }
      this.answerError(msg, this.failure(res));
      return;
    }
  }

  /** restart finds the host serving now, starting one when none does, and tells an initialized agent to read the tools: another host may serve others. */
  private restart(): Promise<unknown> {
    if (!this.restarting) {
      this.restarting = this.o
        .ensure()
        .then((host) => {
          this.use(host);
          if (this.session) this.write({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
        })
        .finally(() => {
          this.restarting = undefined;
        });
    }
    return this.restarting;
  }

  private use(host: Host): void {
    this.base = host.base;
    this.headless = host.health.headless === true;
  }

  /** write sends a message to the agent, nothing once the pipe is closed. */
  private write(msg: Message): void {
    if (!this.closed) this.o.write(msg);
  }

  /** pass writes the host's messages to the agent, and fails a call whose answer did not come. */
  private pass(msg: Message, res: Answered): void {
    for (const m of res.messages) this.write(this.noted(msg, m));
    const request = msg.method !== undefined && msg.id !== undefined;
    if (request && !res.messages.some((m) => m.id === msg.id && m.method === undefined)) {
      this.answerError(msg, `MobAI at ${this.base} stopped answering during this call, so its result is unknown. The next call reconnects.`);
    }
  }

  /** noted is m, with the update note added when m is a finished tool call of msg's on a headless host. */
  private noted(msg: Message, m: Message): Message {
    if (msg.method !== "tools/call" || m.id !== msg.id || !this.headless || this.closed || !this.o.updateNote) return m;
    const result = m.result as { content?: unknown; isError?: boolean } | undefined;
    if (!Array.isArray(result?.content) || result.isError) return m;
    let text = "";
    try {
      text = this.o.updateNote();
    } catch (err) {
      // The call's own answer goes on without it.
      this.o.log(errorText(err));
    }
    return text ? { ...m, result: { ...result, content: [...result.content, { type: "text", text }] } } : m;
  }

  /** answerError answers a request of the agent with text: a tool call as a tool error, anything else as an error. Notifications get nothing. */
  private answerError(msg: Message, text: string): void {
    if (msg.id === undefined || msg.method === undefined) return;
    if (msg.method === "tools/call") {
      this.write({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }], isError: true } });
      return;
    }
    this.write({ jsonrpc: "2.0", id: msg.id, error: { code: INTERNAL_ERROR, message: text } });
  }

  private failure(res: Exclude<Result, Answered>): string {
    if (res.kind === "unreached") return `Nothing answers at ${this.base} now.`;
    if (res.kind === "broken") return `MobAI at ${this.base} stopped answering during this call, so its result is unknown. The next call reconnects.`;
    return `MobAI at ${this.base} refused the request (HTTP ${res.status}${res.text ? `: ${res.text}` : ""}).`;
  }

  /** post sends msg to the host and reads its answer: one JSON message, or the event stream of a call. */
  private async post(msg: Message): Promise<Result> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.session) headers["mcp-session-id"] = this.session;
    if (this.protocol) headers["mcp-protocol-version"] = this.protocol;
    if (this.o.token) headers.authorization = `Bearer ${this.o.token}`;
    let res: Response;
    try {
      res = await this.o.fetch(this.base + this.o.path, { method: "POST", headers, body: JSON.stringify(msg) });
    } catch (err) {
      if (unreached(err)) return { kind: "unreached" };
      // A reset on a pooled connection: the host closed it (stopped), or read
      // the message and died. Only a message without effects may go again.
      if ((err as { stale?: boolean }).stale && msg.method !== "tools/call") return { kind: "unreached" };
      return { kind: "broken" };
    }
    const session = res.headers.get("mcp-session-id") ?? "";
    if (res.status === 202) {
      await res.body?.cancel().catch(() => {});
      // A notification or the agent's own answer: nothing comes back.
      return { kind: "ok", session, messages: [] };
    }
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).trim().slice(0, 300);
      return { kind: "status", status: res.status, text };
    }
    const type = (res.headers.get("content-type") ?? "").toLowerCase();
    try {
      if (type.includes("text/event-stream")) return { kind: "ok", session, messages: await this.events(res) };
      const body = await res.json();
      return { kind: "ok", session, messages: Array.isArray(body) ? body : [body] };
    } catch {
      return { kind: "broken" };
    }
  }

  /**
   * events reads a call's event stream. Progress and other messages before
   * the answer go to the agent as they come; the answer is returned with
   * them. A stream that breaks returns what came, and pass fails the call.
   */
  private async events(res: Response): Promise<Message[]> {
    const out: Message[] = [];
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const events = new SSEEvents();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        for (const event of events.push(decoder.decode(chunk.value, { stream: true }))) {
          const data = eventData(event);
          if (!data) continue;
          const m = JSON.parse(data) as Message;
          // Progress goes on at once: the agent waits on it.
          if (m.method !== undefined) this.write(m);
          else out.push(m);
        }
      }
    } catch {
      // The connection broke: what came is all there is.
    }
    return out;
  }

  /** close ends the session, so the host releases the device claims it holds. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (!this.session) return;
    const headers: Record<string, string> = { "mcp-session-id": this.session };
    if (this.o.token) headers.authorization = `Bearer ${this.o.token}`;
    const done = this.o
      .fetch(this.base + this.o.path, { method: "DELETE", headers })
      .then((res) => res.body?.cancel())
      .catch(() => {});
    // Unref'd: a host that answered at once does not keep Node up 3 s more.
    await Promise.race([done, new Promise((r) => setTimeout(r, 3000).unref())]);
  }
}

/** Lines splits the agent's stdio text into lines, one message each. */
export class Lines {
  private text = "";

  push(chunk: string): string[] {
    this.text += chunk;
    const parts = this.text.split("\n");
    this.text = parts.pop() ?? "";
    return parts.map((l) => l.replace(/\r$/, "")).filter((l) => l.trim() !== "");
  }
}

type Answered = {
  kind: "ok";
  session: string;
  messages: Message[];
};
type Result = Answered | { kind: "unreached" } | { kind: "broken" } | { kind: "status"; status: number; text: string };

/** unreached reports whether a request failed before the host saw it: nothing listens at the address. */
function unreached(err: unknown): boolean {
  return (err as { cause?: { code?: unknown } } | undefined)?.cause?.code === "ECONNREFUSED";
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
