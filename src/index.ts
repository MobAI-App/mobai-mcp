#!/usr/bin/env node
/**
 * MobAI MCP Server (stdio)
 *
 * Mirrors the Go HTTP-based MCP server as a stdio transport.
 * Proxies tool calls to the MobAI HTTP API at 127.0.0.1:8686.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { RESOURCES, getResourceContent } from "./resources.js";

const API_BASE_URL = "http://127.0.0.1:8686/api/v1";
const DEFAULT_TIMEOUT_MS = 300000; // 5 minutes (matches Go httpClient timeout)
const SCREENSHOT_DIR = path.join(os.tmpdir(), "mobai", "screenshots");
const DOWNLOAD_URL = "https://mobai.run/download";

// Message shown when the MobAI desktop app is not reachable at its local API.
const APP_NOT_RUNNING_MESSAGE =
  `Could not reach the MobAI desktop app at 127.0.0.1:8686. ` +
  `Make sure the MobAI desktop app is installed and running, then try again. ` +
  `If you don't have it yet, download and install it from ${DOWNLOAD_URL}.`;

/**
 * Detects the "connection refused" / "could not connect" family of errors that
 * Node's fetch throws when nothing is listening on the MobAI API port. These
 * surface as a TypeError ("fetch failed") whose `cause` carries an errno code
 * such as ECONNREFUSED / ENOTFOUND / ECONNRESET.
 */
function isConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const codes = ["ECONNREFUSED", "ENOTFOUND", "ECONNRESET", "EHOSTUNREACH", "ETIMEDOUT"];
  const cause = (err as any).cause;
  const causeCode = cause && typeof cause === "object" ? cause.code : undefined;
  if (typeof causeCode === "string" && codes.includes(causeCode)) return true;
  // Fallback: undici reports a bare "fetch failed" TypeError for these.
  return err.name === "TypeError" && /fetch failed/i.test(err.message);
}

// ---------------------------------------------------------------------------
// Screenshot helpers
// ---------------------------------------------------------------------------

function ensureScreenshotDir(): void {
  if (!fs.existsSync(SCREENSHOT_DIR)) {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  }
}

/** The file the screenshot API's answer is in ("" when it names none), and the sentence that says so. */
function savedScreenshot(body: any): { file: string; text: string } {
  if (body?.path) {
    return { file: body.path, text: `Screenshot saved to ${body.path}` };
  }
  // Fallback: base64 mode
  if (body?.data) {
    const imgData = Buffer.from(body.data, "base64");
    ensureScreenshotDir();
    const ext = body.format || "png";
    const filename = `screenshot_${Date.now()}.${ext}`;
    const filePath = path.join(SCREENSHOT_DIR, filename);
    fs.writeFileSync(filePath, imgData);
    return { file: filePath, text: `Screenshot saved to ${filePath}` };
  }
  return { file: "", text: JSON.stringify(body, null, 2) };
}

function screenshotToFile(body: any): string {
  return savedScreenshot(body).text;
}

// The largest screenshot file get_screenshot answers with as an image. A larger
// one is answered with its path only, so the reply stays inside clients' response limits.
const MAX_INLINE_SCREENSHOT = 1 << 20;

/** get_screenshot's reply: the image itself with the saved file's path, so the caller sees it without reading the file. */
function screenshotResult(body: any) {
  const { file, text } = savedScreenshot(body);
  const ext = path.extname(file).toLowerCase();
  const mimeType = ext === ".png" ? "image/png" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : "";
  if (mimeType) {
    try {
      const raw = fs.readFileSync(file);
      if (raw.length > 0 && raw.length <= MAX_INLINE_SCREENSHOT) {
        return {
          content: [
            { type: "text" as const, text },
            { type: "image" as const, data: raw.toString("base64"), mimeType },
          ],
        };
      }
    } catch {
      // The file is not readable from here: the path is the answer.
    }
  }
  return textResult(text);
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

/**
 * doRequestRaw performs an HTTP request against the API, optionally with an
 * X-Lease-Token header (empty leaseToken = no header). No error-status
 * folding: the caller gets the body and status and decides how to surface
 * failures.
 */
async function doRequestRaw(
  method: string,
  urlPath: string,
  payload: any,
  leaseToken: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<{ status: number; body: any }> {
  const url = urlPath.startsWith("http") ? urlPath : `${API_BASE_URL}${urlPath}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (leaseToken) headers["X-Lease-Token"] = leaseToken;
    const opts: RequestInit = {
      method,
      headers,
      signal: controller.signal,
    };
    if (payload !== undefined && ["POST", "PUT", "PATCH"].includes(method)) {
      opts.body = typeof payload === "string" ? payload : JSON.stringify(payload);
    }
    let response: Response;
    try {
      response = await fetch(url, opts);
    } catch (err) {
      if (isConnectionError(err)) {
        throw new Error(APP_NOT_RUNNING_MESSAGE);
      }
      throw err;
    }
    clearTimeout(timeoutId);
    const text = await response.text();
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: response.status, body };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * doRequest attaches this process's device lease token as X-Lease-Token, so
 * actions pass claim enforcement when the MobAI "Require device claim"
 * setting is enabled. On a 409 CLAIM_REQUIRED for a device-scoped call it
 * auto-claims the device and retries once, so agents never have to claim
 * explicitly; remaining lease errors are rewritten to MCP-native wording
 * (claim_device, not raw HTTP recipes). No lease held means no header is
 * attached - harmless when the setting is off.
 */
async function doRequest(
  method: string,
  urlPath: string,
  payload?: any,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<any> {
  const deviceId = deviceIdForRequest(urlPath, payload);
  let { status, body } = await doRequestRaw(method, urlPath, payload, deviceId ? leases.get(deviceId) ?? "" : "", timeoutMs);
  if (status < 400) return body;
  if (status === 409 && apiErrorCode(body) === "CLAIM_REQUIRED" && deviceId) {
    let claim: ClaimResult;
    try {
      claim = await claimDevice(deviceId, "");
    } catch (err) {
      throw new Error(`could not auto-claim device ${deviceId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    ({ status, body } = await doRequestRaw(method, urlPath, payload, claim.leaseToken, timeoutMs));
    if (status < 400) return body;
  }
  throw apiHTTPError(status, body);
}

// ---------------------------------------------------------------------------
// Device leasing (claim enforcement)
// ---------------------------------------------------------------------------
//
// The stdio transport is one server process per client session, so Go's
// per-session lease map becomes a per-process map. A process may hold leases
// on several devices at once (multi-device flows are normal: chat between two
// simulators, host app + companion); the request wrapper picks the token
// matching the device a call targets.

/** Random identity for this process, used in default holder labels and clientIds. */
const PROCESS_IDENTITY = crypto.randomBytes(4).toString("hex");

/** deviceID -> lease token held by this process. */
const leases = new Map<string, string>();

/**
 * deviceIdForRequest resolves which device an API call targets: the
 * /devices/{id}/... path segment, else a "device_id" field in the JSON
 * payload (used by e.g. test runs). "" = not device-scoped.
 */
function deviceIdForRequest(urlPath: string, payload?: any): string {
  const id = devicePathId(urlPath);
  if (id) return id;
  if (payload && typeof payload === "object" && typeof payload.device_id === "string") {
    return payload.device_id;
  }
  return "";
}

/**
 * devicePathId extracts the device ID from a /devices/{id}/... API path, or ""
 * when the path is not device-scoped (including the claim/release/renew lease
 * endpoints themselves).
 */
function devicePathId(urlPath: string): string {
  if (!urlPath.startsWith("/devices/")) return "";
  let id = urlPath.slice("/devices/".length).split("/")[0].split("?")[0];
  try {
    id = decodeURIComponent(id);
  } catch {
    // keep the raw segment
  }
  if (id === "" || id === "claim" || id === "release" || id === "renew") return "";
  return id;
}

function apiErrorCode(body: any): string {
  return body && typeof body === "object" && typeof body.code === "string" ? body.code : "";
}

/**
 * apiHTTPError converts an API error response into an agent-facing error.
 * Lease 409s get MCP-native wording; everything else keeps the HTTP status
 * prefix.
 */
function apiHTTPError(status: number, body: any): Error {
  switch (apiErrorCode(body)) {
    case "CLAIM_REQUIRED":
      return new Error(
        "device claim required: call the claim_device tool (device_id optional), then retry; the lease is attached automatically to this session's calls"
      );
    case "DEVICE_IN_USE":
      if (typeof body?.error === "string" && body.error) {
        return new Error(body.error);
      }
      break;
  }
  return new Error(`HTTP ${status}: ${typeof body === "string" ? body : JSON.stringify(body)}`);
}

interface ClaimResult {
  deviceId: string;
  leaseToken: string;
  expiresAt: string;
}

/**
 * claimDevice claims deviceId (or any free local device when empty) for this
 * process and stores the lease token for auto-attach.
 */
async function claimDevice(deviceId: string, holder: string): Promise<ClaimResult> {
  const body: any = { holder: holder || `mcp-session-${PROCESS_IDENTITY}` };
  if (deviceId) {
    body.device = deviceId;
    // Per-process-and-device clientId makes re-claiming the same device
    // idempotent (never a conflict with yourself) while keeping tokens
    // unique across this process's devices. Any-free claims skip it: an
    // idempotent id would hand back the already-claimed device instead of
    // a new free one.
    body.clientId = `mcp-${PROCESS_IDENTITY}-${deviceId}`;
  }
  const { status, body: resp } = await doRequestRaw("POST", "/devices/claim", body, "");
  if (status >= 400) throw apiHTTPError(status, resp);
  const result = resp as ClaimResult;
  leases.set(result.deviceId, result.leaseToken);
  return result;
}

/** releaseToken posts a lease release, treating 404 (already expired) as done. */
async function releaseToken(token: string): Promise<void> {
  const { status } = await doRequestRaw("POST", "/devices/release", { leaseToken: token }, "");
  if (status >= 400 && status !== 404) {
    throw new Error(`release failed with HTTP ${status}`);
  }
}

/**
 * releaseAllLeases best-effort releases every lease this process holds
 * (called on shutdown). Failures are ignored: the server-side lease expires
 * on its own after the idle timeout.
 */
async function releaseAllLeases(): Promise<void> {
  const tokens = [...leases.values()];
  leases.clear();
  await Promise.allSettled(
    tokens.map((token) => doRequestRaw("POST", "/devices/release", { leaseToken: token }, "", 3000))
  );
}

const doGet = (p: string) => doRequest("GET", p);
const doPost = (p: string, body?: any) => doRequest("POST", p, body);
const doDelete = (p: string) => doRequest("DELETE", p);

function textResult(data: any) {
  return {
    content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
  };
}

function errResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = new Server(
  { name: "mobai", version: "1.0.0" },
  {
    capabilities: { tools: {}, resources: {} },
    instructions: `MobAI controls Android and iOS devices. Its MCP resources, and when to read each:
- mobai://reference/device-automation - the full device control reference. The execute_dsl tool description covers the common cases, so read this the first time you need something it does not make obvious
- mobai://reference/testing — .mob script syntax (read ONLY when user asks to create or fix test scripts)
- mobai://reference/debugging — how to attach lldb, set breakpoints, inspect state (read before ANY debug_* tool)
Check available skills in current work directory and load any relevant to the user's request.`,
  }
);

// ---------------------------------------------------------------------------
// Tool definitions — exactly matches Go registerTools()
// ---------------------------------------------------------------------------

const TOOLS = [
  // Device management
  {
    name: "list_devices",
    description:
      'List all connected Android and iOS devices. Devices with "remote": true are physically attached to ANOTHER machine (a peer MobAI node, hostname in "node") and devices with "cloud": true live in a cloud device farm - all MobAI tools (tap, observe, DSL, screenshots, recording) work on them transparently, but host-local tooling (ffmpeg, simctl, adb, xcodebuild) cannot reach them; stay within MobAI tools for those devices. Devices with "inUse": true are claimed by the holder named in "inUseBy" - claim a different device or wait for the lease to expire.',
    inputSchema: { type: "object" as const, properties: {}, required: [] },
  },
  {
    name: "get_device",
    description: "Get details about a specific device",
    inputSchema: {
      type: "object" as const,
      properties: { device_id: { type: "string", description: "Device ID" } },
      required: ["device_id"],
    },
  },
  {
    name: "start_bridge",
    description: "Start the automation bridge on a device. Required before interacting with the device. For cloud devices this allocates the provider session; pass \"app\" to pick the app under test (e.g. the appRef returned by install_app).",
    inputSchema: {
      type: "object" as const,
      properties: {
        device_id: { type: "string", description: "Device ID" },
        app: { type: "string", description: "Cloud devices only: provider app ref to install at session start (bs://…, storage:…, AWS upload ARN). Overrides the saved session config. Ignored for local devices." },
        run_options: { type: "object", description: "Cloud devices only: free-form provider run options (string values) merged into the session config." },
      },
      required: ["device_id"],
    },
  },
  {
    name: "stop_bridge",
    description: "Stop the automation bridge on a device",
    inputSchema: {
      type: "object" as const,
      properties: { device_id: { type: "string", description: "Device ID" } },
      required: ["device_id"],
    },
  },
  // Device leasing (claim enforcement)
  {
    name: "claim_device",
    description:
      "Claim exclusive use of a device for this session. You rarely need this: a host that requires claims auto-claims on your first action, and a host that does not require them needs no claim at all. Do not call it to fix a device that is missing, still connecting, or busy - none of those are lease problems. Use it only to reserve a device up front or to set a custom holder label. A session can hold several devices at once; each lease is attached automatically to subsequent calls targeting its device and auto-renews on every action, expiring only after the app's configured idle timeout. Call release_device when you are done with a device.",
    inputSchema: {
      type: "object" as const,
      properties: {
        device_id: { type: "string", description: "Device ID to claim. Empty = claim any free local device." },
        holder: { type: "string", description: "Short label shown in the MobAI device list, e.g. your agent or task name." },
      },
      required: [],
    },
  },
  {
    name: "release_device",
    description:
      "Release device lease(s) held by this session. With device_id, releases that device's lease; without, releases every lease this session holds. Succeeds quietly if nothing is held. With force, frees a lease this session does not hold (its token was lost, for example by an earlier session that died): give device_id and holder, the holder a DEVICE_IN_USE error names. Force works only when the user allowed force release in MobAI; when it is off, the error says how the user turns it on, so ask them.",
    inputSchema: {
      type: "object" as const,
      properties: {
        device_id: { type: "string", description: "Device to release. Empty = release all devices claimed by this session." },
        force: { type: "boolean", description: "Free the lease on device_id whose holder is holder, without its token." },
        holder: { type: "string", description: "With force: the lease's holder, as a DEVICE_IN_USE error names it." },
      },
      required: [],
    },
  },
  // Screenshot
  {
    name: "get_screenshot",
    description:
      "Capture a fast, low-quality screenshot for LLM visual analysis. Returns the image itself, with the path of the saved file (the path alone when the image is too large to send). The image may be downscaled by an integer factor so its long edge stays ≤ 2000px; when that happens the response includes a scale factor — multiply any coordinates you read off the image by that factor before using them in device actions (tap, swipe, drag, long-press, etc.). UI tree coordinates are already in device pixels, do not scale those. Use this for AI/LLM processing only — for full-quality screenshots use save_screenshot instead. For tap coordinates of what is on screen (OCR text + named icons), use execute_dsl observe with screenshot/ocr instead.",
    inputSchema: {
      type: "object" as const,
      properties: { device_id: { type: "string", description: "Device ID" } },
      required: ["device_id"],
    },
  },
  {
    name: "save_screenshot",
    description:
      "Save a full-quality PNG screenshot to disk. Use this when you need a high-quality image for reporting, debugging, or sharing — not for LLM processing (use get_screenshot instead).",
    inputSchema: {
      type: "object" as const,
      properties: {
        device_id: { type: "string", description: "Device ID" },
        path: { type: "string", description: "Directory to save screenshot to (supports ~/). Defaults to OS temp directory." },
        name: { type: "string", description: "Optional filename (without .png extension)" },
      },
      required: ["device_id"],
    },
  },
  // Debug launch
  {
    name: "debug_app",
    description:
      "Launch an app in debug mode and write logs to a file. Returns the log file path — use Read/Grep to inspect logs. Use kill_app to stop.",
    inputSchema: {
      type: "object" as const,
      properties: {
        device_id: { type: "string", description: "Device ID" },
        bundle_id: { type: "string", description: "Bundle ID of the app to debug" },
        log_path: { type: "string", description: "Directory for log file (supports ~/). Defaults to OS temp directory." },
      },
      required: ["device_id", "bundle_id"],
    },
  },
  // App management
  {
    name: "list_apps",
    description: "List installed apps on the device",
    inputSchema: {
      type: "object" as const,
      properties: { device_id: { type: "string", description: "Device ID" } },
      required: ["device_id"],
    },
  },
  {
    name: "install_app",
    description: "Install an app on the device from a local file path (.apk for Android, .ipa for iOS). For cloud devices nothing is installed directly: the build is uploaded to the provider's app storage and the response returns an appRef - pass it to start_bridge as \"app\" (restart the bridge if a session is already running).",
    inputSchema: {
      type: "object" as const,
      properties: {
        device_id: { type: "string", description: "Device ID" },
        path: { type: "string", description: "Local file path to the app (.apk or .ipa)" },
        resign: { type: "boolean", description: "Sign the IPA with iloader before installing (iOS only)" },
        apple_id: { type: "string", description: "Apple ID for signing (optional; used when resign=true)" },
        password: { type: "string", description: "Apple ID password for signing (optional; uses cached credentials if empty)" },
        profile_path: { type: "string", description: "Provisioning profile to reuse for an offline re-sign (with cert_path/key_path); falls back to online signing if invalid" },
        cert_path: { type: "string", description: "Signing certificate PEM to reuse for an offline re-sign" },
        key_path: { type: "string", description: "Signing private key PEM to reuse for an offline re-sign" },
      },
      required: ["device_id", "path"],
    },
  },
  {
    name: "uninstall_app",
    description: "Uninstall an app from the device",
    inputSchema: {
      type: "object" as const,
      properties: {
        device_id: { type: "string", description: "Device ID" },
        bundle_id: { type: "string", description: "App bundle ID (iOS) or package name (Android)" },
      },
      required: ["device_id", "bundle_id"],
    },
  },
  // DSL execution
  {
    name: "execute_dsl",
    description: `Three rules that decide whether this tool is fast or slow, plus how to recover from the most common failure. They live here, not only in the reference, because agents that never open the reference default to the slow shape (measured: one step per call and 4x the screenshots):
1. BATCH. Pack every step you can confidently predict into ONE call, and end the script with wait_for plus observe to see the result. Split only when the next step depends on screen content you have not seen yet. The same goes for wait_for: a wait on guessed text runs to its full timeout when the app is on another screen. After open_app on an app you have not observed yet, end with {"action":"wait_for","stable":true} and observe instead.
2. Prefer observe with "ui_tree" over screenshots. The tree is faster and far cheaper in context; use a screenshot only for genuinely visual checks (layout, colour, images). Keep the tree small: "compact":true drops coordinates and indentation (about half the tokens, fine when you target by id or text), and "filter":{"text_regex":"..."} returns only the matching elements.
3. TARGET BY PREDICATE, not coordinates. A predicate is precise and survives re-renders, scrolling and other screen sizes; a raw point is none of those, and a coordinate tap reports success even when it lands on the wrong element. Fall back to coords only when the element appears in neither the ui_tree nor OCR (observe with "ocr").
4. On NO_MATCH (the most common failure by far), read the error before retrying: it lists "candidates". An off-screen candidate cannot be tapped, scroll with to_element to bring it into view; add "fully_visible":true when the element is present but cut off by a toolbar or the screen edge, since a partly covered control does not reliably accept a tap. Empty candidates means the element is genuinely absent or not rendered yet, so observe or wait_for instead of guessing another predicate.

The example below is the full command surface. For richer semantics - per-action defaults, platform notes, retry/failure strategies, observe and scroll guidance, web/OCR caveats - read the MCP resource mobai://reference/device-automation. Read it the first time you hit anything the example doesn't make obvious.

Execute a batch of DSL commands on a device. This is the primary tool for all device interaction - tap, type, swipe, observe, launch apps, assertions, web automation, and more.

To find visual/UI bugs on the current screen, run a single {"action":"audit"} step: it returns deterministic findings (touch targets, clipping, alignment, spacing, safe area, accessibility) plus an annotated screenshot whose red boxes are labelled with the element ids in the findings. Findings are evidence, not verdicts - cross-check the annotated screenshot to decide which are real bugs.

Input: JSON string with "version": "0.2" and a "steps" array. Optional script-wide "params" (declared defaults, substituted as \${name}) and "on_fail" (strategy: abort|skip|retry|replan|require_user; retry also takes max_retries, retry_delay_ms, fallback_strategy). Any step may carry its own "on_fail".

Every action below appears at least once - this is the full command surface (semantics, defaults, and platform notes are in mobai://reference/device-automation):
{"version":"0.2","params":{"query":"shoes"},"on_fail":{"strategy":"retry","max_retries":2,"retry_delay_ms":1000,"fallback_strategy":{"strategy":"skip"}},"steps":[
  {"action":"open_app","bundle_id":"com.apple.Preferences","fresh":true,"debug":false},
  {"action":"kill_app","bundle_id":"com.apple.mobilesafari"},
  {"action":"open_link","url":"myapp://profile/42"},
  {"action":"fold","state":"closed"},
  {"action":"tap","predicate":{"text_contains":"Wi-Fi","type":"button"}},
  {"action":"tap","coords":{"x":200,"y":640}},
  {"action":"double_tap","predicate":{"text":"Photo"}},
  {"action":"two_finger_tap","predicate":{"text":"Map"}},
  {"action":"long_press","predicate":{"text":"Item"},"duration_ms":1000},
  {"action":"pinch","predicate":{"text_contains":"Map"},"scale":0.5,"velocity":1.0},
  {"action":"type","text":"\${query}","predicate":{"type":"input"},"clear_first":true,"dismiss_keyboard":true},
  {"action":"type_secret","secret_id":"test-account-password","predicate":{"type":"input","text_contains":"Password"}},
  {"action":"clear","predicate":{"type":"input"}},
  {"action":"toggle","predicate":{"type":"switch","text_contains":"Wi-Fi"},"state":"on"},
  {"action":"press_key","key":"enter"},
  {"action":"swipe","direction":"up","distance":"medium"},
  {"action":"swipe","from_coords":{"x":200,"y":600},"to_coords":{"x":200,"y":200},"duration_ms":300},
  {"action":"scroll","direction":"down","to_element":{"predicate":{"text":"Privacy"}},"predicate":{"type":"scrollview"},"max_scrolls":10,"amount":"page"},
  {"action":"scroll","direction":"down","to_element":{"predicate":{"text":"General"},"fully_visible":true}},
  {"action":"drag","from":{"predicate":{"text":"Item"}},"to_element":{"predicate":{"text":"Trash"}},"press_duration_ms":500,"hold_duration_ms":200,"duration_ms":500},
  {"action":"drag","from_coords":{"x":100,"y":400},"to_coords":{"x":300,"y":400}},
  {"action":"drag_path","points":[{"x":100,"y":400,"duration_ms":200},{"x":150,"y":300,"duration_ms":150},{"x":300,"y":500,"duration_ms":300}]},
  {"action":"navigate","target":"home"},
  {"action":"set_location","lat":40.7128,"lon":-74.0060},
  {"action":"reset_location"},
  {"action":"siri","prompt":"Search YouTube for cat videos"},
  {"action":"if_exists","predicate":{"text":"Allow"},"then":[{"action":"tap","predicate":{"text":"Allow"}}],"else":[{"action":"tap","predicate":{"text":"Don't Allow"}}]},
  {"action":"repeat","times":"3","body":[{"action":"tap","predicate":{"text":"Increment"}}]},
  {"action":"repeat","while":{"text":"Loading"},"max_iterations":20,"body":[{"action":"delay","duration_ms":500}]},
  {"action":"run_script","script":"var r = http.get('https://api.example.com/seed'); vars.seed_id = JSON.parse(r.body).id;"},
  {"action":"eval_script","script":"1 + 1","store_as":"two"},
  {"action":"delay","duration_ms":1000},
  {"action":"wait_for","predicate":{"text":"Welcome"},"timeout_ms":5000,"poll_interval_ms":500},
  {"action":"assert_exists","predicate":{"text":"Success"},"timeout_ms":3000},
  {"action":"assert_not_exists","predicate":{"text":"Error"}},
  {"action":"assert_count","predicate":{"type":"cell"},"count":5},
  {"action":"assert_screen_changed","threshold_percent":15},
  {"action":"metrics_start","types":["system_cpu","fps"],"interval_ms":1000,"label":"login_flow","capture_logs":true,"thresholds":{"cpu_high":80,"fps_low":45}},
  {"action":"metrics_stop","format":"summary"},
  {"action":"record_start","file_path":"/tmp/mobai/rec"},
  {"action":"record_stop"},
  {"action":"select_web_context","url_contains":"google.com"},
  {"action":"navigate","context":"web","url":"https://example.com"},
  {"action":"tap","context":"web","predicate":{"css_selector":"button.submit"}},
  {"action":"type","context":"web","predicate":{"css_selector":"input#email"},"text":"user@example.com","clear_first":true},
  {"action":"execute_js","context":"web","script":"return document.title","async":false},
  {"action":"screenshot","file_path":"/tmp/mobai","name":"final_state"},
  {"action":"wait_for","stable":true,"timeout_ms":3000},
  {"action":"observe","include":["ui_tree"],"only_visible":true,"filter":{"text_regex":"Settings|Wi-Fi"},"store_as":"end_state"},
  {"action":"audit"}
]}

Predicate - object passed in a step's "predicate"/"from"/"to_element". Combine fields (AND); prefer text_contains over exact text. All native fields:
{"text":"exact","text_contains":"substr","text_starts_with":"prefix","text_regex":"\\d+ items","value":"typed value","value_contains":"typed substr","type":"button|input|switch|text|image|cell|scrollview","accessibility_id":"login_btn","enabled":true,"visible":true,"selected":false,"index":0,"bounds_hint":"top_half|bottom_half|left_half|right_half|center","near":{"text_contains":"Email","direction":"below|above|left|right|any","max_distance":100},"parent_of":{"text":"child label"}}
Web predicate (context:"web") uses instead: {"css_selector":"button.submit"}.`,
    inputSchema: {
      type: "object" as const,
      properties: {
        device_id: { type: "string", description: "Device ID" },
        commands: { type: "string", description: "DSL script as JSON string with version and steps" },
      },
      required: ["device_id", "commands"],
    },
  },
  // Test management
  {
    name: "test_get_active",
    description:
      "Get the currently active test project directory and its .mob test cases. Use this to discover the project path and available tests. The agent can then read/write/create/delete .mob files directly in the returned directory.",
    inputSchema: { type: "object" as const, properties: {}, required: [] },
  },
  {
    name: "test_list_projects",
    description: "List all known test project directories with their .mob test cases. Each project is a directory containing .mob script files.",
    inputSchema: { type: "object" as const, properties: {}, required: [] },
  },
  {
    name: "test_run",
    description: "Run a .mob test case on a device. The case_path is relative to the project directory. Pass params to supply values for ${name} substitution in the script.",
    inputSchema: {
      type: "object" as const,
      properties: {
        project_dir: { type: "string", description: "Absolute path to the project directory" },
        case_path: { type: "string", description: "Relative path to the .mob file within the project, e.g. auth/login.mob" },
        device_id: { type: "string", description: "Device ID to run the test on" },
        params: { type: "object", additionalProperties: { type: "string" }, description: "Optional key-value parameters for ${name} substitution in the script" },
      },
      required: ["project_dir", "case_path", "device_id"],
    },
  },
  // Live app debugging via lldb-dap. iOS only. Read mobai://reference/debugging
  // before using any of these.
  {
    name: "debug_attach",
    description:
      "Start a debug session for an iOS app. Provide either bundle_id (launches and attaches) or pid (attaches to a running process). Optional breakpoints[] are armed before the target resumes. Read mobai://reference/debugging first.",
    inputSchema: {
      type: "object" as const,
      properties: {
        device_id: { type: "string", description: "Device ID" },
        bundle_id: { type: "string", description: "App bundle ID to launch and attach. Either this or pid is required." },
        pid: { type: "number", description: "Attach to an already-running PID. Either this or bundle_id is required." },
        breakpoints: {
          type: "array",
          items: { type: "string" },
          description: `Initial breakpoint specs. "File.swift:42" (preferred), "Module.Type.method" (no parameter signature), "-[Class method:]", or runtime symbol.`,
        },
        stop_on_entry: { type: "boolean", description: "Simulator only — pause at first instruction." },
      },
      required: ["device_id"],
    },
  },
  {
    name: "debug_state",
    description:
      "Query the current debug session. Returns {state, breakpoints} by default. Set include_stack=true to also fetch the stack of the stopped thread; include_vars=true to also fetch frame[0] locals; include_threads=true to enumerate all threads.",
    inputSchema: {
      type: "object" as const,
      properties: {
        device_id: { type: "string", description: "Device ID" },
        include_stack: { type: "boolean", description: "Include stack of stopped thread." },
        include_vars: { type: "boolean", description: "Include frame[0] locals." },
        include_threads: { type: "boolean", description: "Include all threads." },
      },
      required: ["device_id"],
    },
  },
  {
    name: "debug_breakpoint",
    description:
      "Add or remove a breakpoint in the active debug session. For action=add provide spec; for action=remove provide id.",
    inputSchema: {
      type: "object" as const,
      properties: {
        device_id: { type: "string", description: "Device ID" },
        action: { type: "string", enum: ["add", "remove"], description: `"add" or "remove"` },
        spec: { type: "string", description: `Breakpoint spec for action=add. "File.swift:42", "Module.Type.method", "-[Class method:]", or runtime symbol.` },
        id: { type: "number", description: "Breakpoint id for action=remove." },
      },
      required: ["device_id", "action"],
    },
  },
  {
    name: "debug_eval",
    description:
      `Evaluate a Swift/ObjC expression at the current pause. Session must be paused. Examples: "p defaultPrivate", "po self.viewModel.user.email", "frame variable".`,
    inputSchema: {
      type: "object" as const,
      properties: {
        device_id: { type: "string", description: "Device ID" },
        expression: { type: "string", description: "Expression to evaluate" },
        frame_id: { type: "number", description: "Optional frame id to evaluate in" },
      },
      required: ["device_id", "expression"],
    },
  },
  {
    name: "debug_step",
    description:
      `Advance the target.\n  "in" — step into next call (blocks ~ms, returns {state, breakpoints, stack, frame0_locals})\n  "over" — step over next call (same shape)\n  "out" — run until current frame returns (same shape)\n  "continue" — resume until next breakpoint (fire-and-forget; returns just {state, breakpoints} — poll debug_state for next stop)`,
    inputSchema: {
      type: "object" as const,
      properties: {
        device_id: { type: "string", description: "Device ID" },
        direction: { type: "string", enum: ["in", "over", "out", "continue"], description: `"in" | "over" | "out" | "continue"` },
        include_stack: { type: "boolean", description: `Include the new stack. Default true. Ignored for direction="continue".` },
        include_vars: { type: "boolean", description: `Include the new frame[0] locals. Default true. Ignored for direction="continue".` },
      },
      required: ["device_id", "direction"],
    },
  },
  {
    name: "debug_detach",
    description: "End the debug session. Pass kill=true to terminate the debuggee; otherwise it keeps running.",
    inputSchema: {
      type: "object" as const,
      properties: {
        device_id: { type: "string", description: "Device ID" },
        kill: { type: "boolean", description: "Terminate debuggee on detach." },
      },
      required: ["device_id"],
    },
  },
];

// ---------------------------------------------------------------------------
// List tools
// ---------------------------------------------------------------------------

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools: TOOLS };
});

// ---------------------------------------------------------------------------
// Resources (reference docs)
// ---------------------------------------------------------------------------

server.setRequestHandler(ListResourcesRequestSchema, async () => {
  return { resources: RESOURCES };
});

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  const { uri } = request.params;
  const text = getResourceContent(uri);
  if (text == null) {
    throw new Error(`Unknown resource: ${uri}`);
  }
  return {
    contents: [{ uri, mimeType: "text/plain", text }],
  };
});

// ---------------------------------------------------------------------------
// Tool call handler
// ---------------------------------------------------------------------------

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    switch (name) {
      // Device management
      case "list_devices":
        return textResult(await doGet("/devices"));

      case "get_device":
        return textResult(await doGet(`/devices/${args?.device_id}`));

      case "start_bridge": {
        const body: any = {};
        if (args?.app) body.app = args.app;
        if (args?.run_options && typeof args.run_options === "object") {
          const runOptions: Record<string, string> = {};
          for (const [k, v] of Object.entries(args.run_options as Record<string, unknown>)) {
            runOptions[k] = String(v);
          }
          if (Object.keys(runOptions).length > 0) body.runOptions = runOptions;
        }
        return textResult(await doPost(`/devices/${args?.device_id}/bridge/start`, Object.keys(body).length > 0 ? body : undefined));
      }

      case "stop_bridge":
        return textResult(await doPost(`/devices/${args?.device_id}/bridge/stop`));

      // Device leasing
      case "claim_device": {
        // "device" is the HTTP route's name for it; an agent that knows that
        // one sends it here too, and must not get some other device instead.
        const deviceId = (args?.device_id as string) || (args?.device as string) || "";
        const resp = await claimDevice(deviceId, (args?.holder as string) || "");
        return textResult(
          `Claimed device ${resp.deviceId} (lease expires ${resp.expiresAt}). The lease auto-renews on every action from this session; call release_device when you are done.`
        );
      }

      case "release_device": {
        const deviceId = (args?.device_id as string) || (args?.device as string) || "";
        if (args?.force === true) {
          const holder = (args?.holder as string) || "";
          if (!deviceId) throw new Error("force needs device_id");
          if (!holder) throw new Error("force needs holder: the holder a DEVICE_IN_USE error names");
          const { status, body } = await doRequestRaw("POST", "/devices/release", { device: deviceId, holder, force: true }, "");
          if (status >= 400) {
            throw new Error(typeof body?.error === "string" && body.error ? body.error : `HTTP ${status}: ${JSON.stringify(body)}`);
          }
          // A token this process still had for the device is dead now.
          leases.delete(deviceId);
          if (body?.status === "kept") {
            return textResult(`Kept ${deviceId}: it stays claimed for its App Builder session until the user frees it.`);
          }
          return textResult(`Lease on ${deviceId} (holder ${holder}) released.`);
        }
        if (deviceId) {
          const token = leases.get(deviceId);
          if (!token) return textResult(`No lease held by this session for device ${deviceId}.`);
          leases.delete(deviceId);
          await releaseToken(token);
          return textResult(`Lease on ${deviceId} released.`);
        }
        const held = [...leases.entries()];
        leases.clear();
        if (held.length === 0) return textResult("No leases held by this session.");
        const released: string[] = [];
        for (const [id, token] of held) {
          try {
            await releaseToken(token);
            released.push(id);
          } catch {
            // expired server-side = already released
          }
        }
        released.sort();
        return textResult(`Released ${held.length} lease(s): [${released.join(" ")}].`);
      }

      // Screenshots
      case "get_screenshot": {
        const body = await doGet(`/devices/${args?.device_id}/screenshot?low_quality=true`);
        return screenshotResult(body);
      }

      case "save_screenshot": {
        const params = new URLSearchParams();
        if (args?.path) params.set("path", args.path as string);
        if (args?.name) params.set("name", args.name as string);
        const query = params.toString();
        const body = await doGet(`/devices/${args?.device_id}/screenshot${query ? "?" + query : ""}`);
        return textResult(screenshotToFile(body));
      }

      // App management
      case "debug_app": {
        const body: any = { bundleId: args?.bundle_id };
        if (args?.log_path) body.logPath = args.log_path;
        return textResult(await doPost(`/devices/${args?.device_id}/debug/launch`, body));
      }

      case "list_apps":
        return textResult(await doGet(`/devices/${args?.device_id}/apps`));

      case "install_app": {
        const body: any = { path: args?.path };
        if (args?.resign) {
          body.resign = true;
          if (args?.apple_id) body.appleId = args.apple_id;
          if (args?.password) body.password = args.password;
          if (args?.profile_path) body.profilePath = args.profile_path;
          if (args?.cert_path) body.certPath = args.cert_path;
          if (args?.key_path) body.keyPath = args.key_path;
        }
        return textResult(await doPost(`/devices/${args?.device_id}/install-app`, body));
      }

      case "uninstall_app":
        return textResult(await doDelete(`/devices/${args?.device_id}/apps/${encodeURIComponent(args?.bundle_id as string)}`));

      // DSL execution
      case "execute_dsl": {
        const commandsStr = args?.commands as string;
        if (!commandsStr) throw new Error("commands is required");
        let script: any;
        try {
          script = JSON.parse(commandsStr);
        } catch {
          throw new Error("invalid DSL JSON: " + commandsStr);
        }
        const body = await doPost(`/devices/${args?.device_id}/dsl/execute`, script);
        return textResult(body);
      }

      // Test management
      case "test_get_active":
        return textResult(await doGet("/tests/active"));

      case "test_list_projects":
        return textResult(await doGet("/tests/projects"));

      case "test_run": {
        const body: any = {
          project_dir: args?.project_dir,
          case_path: args?.case_path,
          device_id: args?.device_id,
        };
        const rawParams = args?.params;
        if (rawParams && typeof rawParams === "object") {
          const params: Record<string, string> = {};
          for (const [k, v] of Object.entries(rawParams as Record<string, unknown>)) {
            params[k] = String(v);
          }
          body.params = params;
        }
        return textResult(await doPost("/tests/cases/run", body));
      }

      // Debug session
      case "debug_attach": {
        const dev = args?.device_id as string;
        const bundleID = args?.bundle_id as string | undefined;
        const pid = args?.pid as number | undefined;
        if (!bundleID && !pid) throw new Error("either bundle_id or pid is required");
        const body: any = {};
        if (Array.isArray(args?.breakpoints)) body.breakpoints = args!.breakpoints;
        if (args?.stop_on_entry) body.stopOnEntry = true;
        let path: string;
        if (pid && pid > 0) {
          body.pid = pid;
          path = `/devices/${dev}/debug-session/attach-running`;
        } else {
          body.bundleId = bundleID;
          path = `/devices/${dev}/debug-session/attach`;
        }
        return textResult(await doPost(path, body));
      }

      case "debug_detach": {
        const dev = args?.device_id as string;
        const body: any = args?.kill ? { kill: true } : {};
        return textResult(await doRequest("DELETE", `/devices/${dev}/debug-session`, body));
      }

      case "debug_state": {
        const dev = args?.device_id as string;
        const includeStack = args?.include_stack === true;
        const includeVars = args?.include_vars === true;
        const includeThreads = args?.include_threads === true;
        const base = `/devices/${dev}/debug-session`;
        const snap: any = await doGet(base);
        if (snap?.state === "paused") {
          if (includeThreads) {
            const t: any = await doGet(`${base}/threads`);
            snap.threads = t?.threads;
          }
          if (includeStack || includeVars) {
            const stack: any = await doGet(`${base}/stack`);
            if (includeStack) snap.stack = stack?.frames;
            if (includeVars && Array.isArray(stack?.frames) && stack.frames.length > 0) {
              const frameID = stack.frames[0].id;
              const vars: any = await doGet(`${base}/frames/${frameID}/variables`);
              snap.frame0_locals = vars?.scopes;
            }
          }
        }
        return textResult(snap);
      }

      case "debug_breakpoint": {
        const dev = args?.device_id as string;
        const action = args?.action as string;
        if (action === "add") {
          const spec = args?.spec as string;
          if (!spec) throw new Error("spec is required for action=add");
          return textResult(await doPost(`/devices/${dev}/debug-session/breakpoints`, { spec }));
        } else if (action === "remove") {
          const id = args?.id as number;
          if (!id || id <= 0) throw new Error("id is required for action=remove");
          return textResult(await doDelete(`/devices/${dev}/debug-session/breakpoints/${id}`));
        }
        throw new Error(`action must be "add" or "remove"`);
      }

      case "debug_eval": {
        const dev = args?.device_id as string;
        const body: any = { expression: args?.expression };
        if (args?.frame_id) body.frameId = args.frame_id;
        return textResult(await doPost(`/devices/${dev}/debug-session/eval`, body));
      }

      case "debug_step": {
        const dev = args?.device_id as string;
        const direction = args?.direction as string;
        if (!direction) throw new Error(`direction is required ("in" | "over" | "out")`);
        const body: any = { direction };
        if (typeof args?.include_stack === "boolean") body.includeStack = args.include_stack;
        if (typeof args?.include_vars === "boolean") body.includeVars = args.include_vars;
        return textResult(await doPost(`/devices/${dev}/debug-session/step`, body));
      }

      default:
        return { content: [{ type: "text" as const, text: `Unknown tool: ${name}` }], isError: true };
    }
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return errResult("Request timed out");
    }
    return errResult(error);
  }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

// Best-effort lease cleanup on shutdown. Failures are ignored and nothing
// here may block or throw: the server-side idle timeout is the backstop.
let shuttingDown = false;
function shutdown(exitCode?: number): void {
  if (shuttingDown) return;
  shuttingDown = true;
  releaseAllLeases()
    .catch(() => {})
    .finally(() => {
      if (exitCode !== undefined) process.exit(exitCode);
    });
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
// A closed terminal sends SIGHUP; without a handler Node exits at once and
// the leases stay until the idle timeout.
process.on("SIGHUP", () => shutdown(0));
// StdioServerTransport does not watch for stdin EOF (the normal way an MCP
// client ends a stdio session), so watch it here; the pending release fetches
// keep the event loop alive until they settle, then the process exits.
process.stdin.on("end", () => shutdown());
process.stdin.on("close", () => shutdown());

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch(console.error);
