export const RESOURCES = [
  {
    uri: "mobai://reference/device-automation",
    name: "Device Automation Reference",
    description: "How to control Android and iOS devices — guide, all actions, predicates, and failure strategies",
    mimeType: "text/plain",
  },
  {
    uri: "mobai://reference/testing",
    name: "Testing Reference",
    description: "Testing workflow, rules, error fixes, and .mob script syntax for test generation",
    mimeType: "text/plain",
  },
  {
    uri: "mobai://claude-code-preview",
    name: "Claude Code Preview Setup",
    description: "How to preview a MobAI device's control UI inside Claude Code's preview panel",
    mimeType: "text/plain",
  },
  {
    uri: "mobai://reference/debugging",
    name: "App Debugging Reference",
    description: "How to attach lldb, set breakpoints, inspect stack/variables, evaluate Swift/ObjC expressions — read before any debug_* tool",
    mimeType: "text/plain",
  },
];

export function getResourceContent(uri: string): string | null {
  switch (uri) {
    case "mobai://reference/device-automation":
      return DEVICE_AUTOMATION_REF;
    case "mobai://reference/testing":
      return TESTING_REF;
    case "mobai://claude-code-preview":
      return CLAUDE_CODE_PREVIEW;
    case "mobai://reference/debugging":
      return DEBUGGING_REF;
    default:
      return null;
  }
}

const CLAUDE_CODE_PREVIEW = `<claude-code-preview>
Prerequisite: the MobAI desktop app must be running. It owns the
localhost 8787 web server the preview panel will render.

1. Call list_devices and grab the device's id and controlUrl.

2. Write .claude/launch.json at the project root (or, inside a git
   worktree, at the worktree root):

   {
     "version": "0.0.1",
     "configurations": [{
       "name": "MobAI — <device name>",
       "runtimeExecutable": "sleep",
       "runtimeArgs": ["86400"],
       "port": 8787,
       "url": "<controlUrl>"
     }]
   }

   - runtimeExecutable + runtimeArgs is a no-op lifetime anchor for
     Claude Code's panel; the real server is MobAI.
   - port is the localhost port Claude Code binds the preview to;
     always 8787 for MobAI.
   - url is the device-specific URL (controlUrl from step 1) that the
     panel actually displays.

3. Call the mcp__Claude_Preview__preview_start tool with the "name"
   from the configuration above.
</claude-code-preview>
`;

const DEVICE_AUTOMATION_REF = `<device-automation-reference>

<guide>
  All device interaction goes through DSL scripts via MCP execute_dsl tool or POST /devices/{id}/dsl/execute.

  <script-format>
    execute_dsl takes "steps", a JSON array of step objects (not a string), and the script-wide options below as arguments beside it, e.g. "on_fail": {"strategy": "retry", "max_retries": 2}. A .mob script or an HTTP call to /dsl/execute is the whole object: {"version": "0.2", "steps": [...actions...]} (the version may be left out).
    Optional "params": {"name": "default_value"} declares parameters. Callers supply values via the API; \${name} is substituted in step string fields at runtime.
    Optional "alerts": "accept" (or "dismiss") auto-dismisses system alerts (permission prompts, crash dialogs) that block a step: checked after a failed step and after open_app, then the step retries once. accept taps the allow-style button, dismiss the deny-style one. In-app dialogs are never touched.
    Optional "settle": true makes each tap wait for a moving target to stop first (up to 500ms), as .mob test runs do. Use it for a saved flow replayed without observing first; leave it off after an observe, where the screen is already still. It does not wait for an element to appear: use wait_for for that.
  </script-format>

  <important>
    Every execute_dsl call answers with the screen it ended on: its visible ui_tree, read once the screen is still. So do not end with observe or wait_for stable. Add an observe step at the end only to ask for something else (include screenshot, ocr, activity, installed_apps; a filter; compact): it replaces that answer, and the wait for a still screen still comes before it. Pass "observe": false when you do not need the screen.
    Put no wait_for between steps on the same screen. A step does not wait for its target to appear, so after a step that opens another screen, sheet or menu, wait_for the element the next step acts on (it returns as soon as that shows).
    Never add delay: a step returns once its action is done, and a result to wait for is a wait_for on the element it should show. Turn a picker wheel (date, time) with select_picker, not swipes.
  </important>

  <scroll-vs-swipe>scroll is semantic (direction = where to look); swipe is physical (direction = finger movement). Prefer scroll with to_element to find off-screen elements.</scroll-vs-swipe>

  <observe-guidance>
    Prefer UI tree and OCR over screenshots — screenshots consume far more context and are slower. Only use screenshots for visual verification (layout, colors, images).
    only_visible: false — use ONLY for data collection from scrollable views (returns ALL elements including off-screen). NEVER when interacting — off-screen elements cannot be tapped.
    compact: true — token-lean ui_tree (same elements as the full tree, as flat [index] Type "label" #id [state] lines; coordinates and indentation removed, ~2x fewer tokens). Use when you select by id/index/text. Keep the default full tree when you need coordinates or spatial layout (e.g. coordinate taps, near/spatial reasoning).
  </observe-guidance>

  <ocr-fallback>
    iOS only. When UI tree has suspiciously few elements but screen has more content (React Native, Flutter, custom-rendered apps, system dialogs like Sign in with Apple), use observe with "ocr". Returns text with tap coordinates for elements missing from UI tree, plus detected icons: unlabelled glyphs (like, share, bookmark, tab bar items) located by shape and named with a shortlist of candidates, nearest first. Icons carry "distance" NOT confidence: lower = closer match (0.3 strong, 0.7 threshold). Do not read it as a probability. OCR text and icons expose ONE coordinate pair: centerX/centerY, the point to tap. Sizes are width/height around that center; there are no corner coordinates. Trust the shortlist over a screenshot squint, but resolve ambiguous names (e.g. "bookmark|payment") from screen context. A screenshot-only observe (include: ["screenshot"]) attaches OCR text and icons automatically.
  </ocr-fallback>

  <execution-modes>
    Default (explore mode): only the last observe in a script runs — earlier observes come back as "skipped": true with a "skip_reason", which is not a failure. This is the right mode for the typical pattern: actions first, then one observe at the end to see the result. If a step fails, the error includes a debug UI tree so you don't need a separate observe.
    Deterministic mode ({"version": "0.2", "mode": "deterministic", "steps": [...]}): every observe runs. Use only when you need to capture screen state between actions within a single script (rare — prefer separate execute_dsl calls so you can reason between steps).
  </execution-modes>

  <batching>You MUST pack as many steps as you can confidently predict into one execute_dsl call. Split only when the next step depends on screen content you haven't seen yet.</batching>

  <workflow>Plan from the screen the last call answered with → act via execute_dsl, every predictable step in one call → read the screen it answers with → repeat until done.</workflow>

  <siri-shortcuts>
    iOS only. Before navigating through multiple screens to reach a feature, check if Siri can take you there directly. Many apps register SiriKit intents and App Shortcuts — a single siri action can replace 5-10 tap/scroll/wait steps.
    Use observe with include: installed_apps to check what an app exposes. Common shortcuts: play media, send messages, open specific screens, make payments, start workouts, get directions.
    Examples: "Open my cart in Amazon", "Play my playlist on Spotify", "Show my reservations in Booking", "Search YouTube for cats".
    If Siri asks a follow-up question, dismiss and re-invoke with a more specific prompt that includes the missing detail.
    Always prefer siri over manual UI navigation when the app supports it — it is faster, more reliable, and survives UI redesigns.
  </siri-shortcuts>

  <per-app-skills>
    Before working with a known app, check ~/.claude/skills/ for a skill matching its bundle id or name (e.g. com-instagram-android, uber) and load it — it may already encode selectors, flows, and quirks learned on a prior run.
    When you discover app-specific gotchas that would cost future sessions time — unstable selectors that only work with a specific predicate, hidden taps, flows that need an extra wait_for, React Native / Flutter screens that need OCR, dialogs that hijack input — create or update a skill at ~/.claude/skills/&lt;app-slug&gt;/SKILL.md capturing the finding. Keep each skill short: the specific quirk, the selector/flow that works, and one sentence on why the obvious approach fails. Do not write generic mobile-automation advice there — that belongs in this reference.

    Also save reusable multi-step flows as labeled mobai CLI command sequences inside the same SKILL.md. When you confirm a flow works (login, dismiss onboarding, open-settings-and-toggle-X, checkout), add a section with a heading like "## Flow: login" and a fenced shell code block of "mobai ..." commands in order — one per step. Mark variable inputs with placeholders (&lt;EMAIL&gt;, &lt;OTP_CODE&gt;) so future sessions know what to substitute. On next run, replay the commands (shell them out or translate to execute_dsl) with placeholders substituted — this avoids re-deriving the flow from scratch. Shell commands are saved (not JSON DSL) because the MobAI CLI does not execute DSL JSON blobs, and shell commands stay replayable from either CLI or MCP sessions. If a snippet breaks because the app changed, update it in place.
  </per-app-skills>

  <screenshot-tools>
    get_screenshot — fast low-quality image for LLM visual analysis.
    save_screenshot — full-quality PNG for reporting, debugging, or sharing.
    A screenshot is a single settled frame — it cannot capture motion. Anything transient (animations, transitions, loading spinners; a screen transition is often only ~300ms) will be missed or caught mid-frame. To verify transitional behavior, use record_start/record_stop, which samples continuously and flags suspicious frames.
  </screenshot-tools>

  <infinite-scrolling>To collect data from infinite-scrolling views (feeds, search results), scroll to load a batch first, then observe with only_visible:false to get all loaded items in one go.</infinite-scrolling>

  <troubleshooting>
    Element not visible — use scroll with to_element to find it.
    App launches and page transitions take time — use wait_for or delay.
    Observe before acting on unfamiliar screens.
    NO_MATCH / failed assert_exists: if the element exists off-screen, the error lists it under "candidates" — scroll to bring it into view (off-screen elements cannot be tapped). If the error says the candidates are on screen without being visible yet, the element is still appearing or is covered (keyboard, sheet): wait_for it rather than scrolling. Empty candidates means it is genuinely absent or not yet rendered.
  </troubleshooting>

  <device-leasing>
    Do not claim devices. Most hosts do not require it, and one that does says so: a call fails with 409 CLAIM_REQUIRED. That error is the only reason to claim. A device that is missing, still connecting, or busy is not a lease problem and claiming will not fix it.
    Over MCP a CLAIM_REQUIRED failure is handled for you - the device is claimed and the call retried - so claim_device is only for reserving a device up front or setting a holder label. Over plain HTTP, POST /api/v1/devices/claim with {"device":"id","holder":"your name"} and send the returned leaseToken as X-Lease-Token on later calls.
    Release with release_device, or over HTTP POST /api/v1/devices/release with {"leaseToken":"..."} (or the token in the X-Lease-Token header). POST /api/v1/devices/renew takes the token the same way.
    A DEVICE_IN_USE error names the current holder - pick another device or wait for its lease to expire.
    Lost the token of your own lease (an earlier session died, a token was not kept)? Force release frees a lease by its device and holder, if the user allowed it in MobAI: release_device with device_id, force: true and holder (the holder the DEVICE_IN_USE error names), or POST /api/v1/devices/release with {"device":"id","holder":"name","force":true}. When it is off the call fails with FORCE_RELEASE_DISABLED and the steps the user takes to turn it on: ask the user to do them, or wait for the lease to expire. Never force-release a lease another agent holds.
  </device-leasing>
</guide>

<common-types>
  <coordinates>{"x": int, "y": int}</coordinates>
  <target-element>{"predicate": Predicate}</target-element>

  <predicate context="native">
    <note>Prefer text_contains or text_regex over text (exact match) — UI text often changes with state, locale, or dynamic content. Exact match breaks easily.</note>
    <field name="text" type="string">Exact match — use only when the full text is short, static, and unique</field>
    <field name="text_contains" type="string">Substring, case-insensitive — preferred for most matching</field>
    <field name="text_starts_with" type="string">Prefix match</field>
    <field name="text_regex" type="string">Regex pattern — use for dynamic text (numbers, dates, counts)</field>
    <field name="value" type="string">Exact match on the element's entered/current value (not its label/placeholder). Use to verify what was typed into a field — text matching sees the placeholder, value sees the content. Shown as content="..." in the UI tree. Secure fields are masked, so only length/non-empty is meaningful.</field>
    <field name="value_contains" type="string">Substring match (case-insensitive) on the entered/current value</field>
    <field name="type" type="string">button, input, switch, text, image, cell, scrollview</field>
    <field name="accessibility_id" type="string">Exact match on the #id shown in UI tree (without the # prefix)</field>
    <field name="enabled" type="bool">Enabled state</field>
    <field name="visible" type="bool">Visible state</field>
    <field name="selected" type="bool">Selected state</field>
    <field name="near" type="NearPredicate">{"text_contains": "Email", "direction": "below|above|left|right|any", "max_distance": 100}</field>
    <field name="bounds_hint" type="string">top_half, bottom_half, left_half, right_half, center</field>
    <field name="parent_of" type="Predicate">Find parent containing child</field>
    <field name="index" type="int">0-based Nth match disambiguator</field>
  </predicate>

  <predicate context="web">
    <field name="css_selector" type="string">CSS selector</field>
  </predicate>

  <failure-strategy>
    Per-step or script-wide via on_fail.
    abort (default) | skip | retry (+ max_retries, retry_delay_ms, fallback_strategy) | replan | require_user
    <example>{"on_fail": {"strategy": "retry", "max_retries": 3, "retry_delay_ms": 1000, "fallback_strategy": {"strategy": "skip"}}}</example>
  </failure-strategy>
</common-types>

<native-actions>
  Most actions accept predicate and/or coords to target elements. Only unique fields listed.

  <action name="open_app">
    <field name="bundle_id" required="yes"/>
    <field name="fresh" type="bool">Kill the app before launching to ensure a clean start from the home screen. Use when the app may have been left on an arbitrary screen from a previous run, and always with arguments/environment so they reach a new process.</field>
    <field name="arguments" type="string[]">Process arguments for this launch only. iOS: argv, so user-default overrides and XCTest-style flags work (-AppleLanguages (en), -AppleLocale en_US, -UITesting). Android: am start intent extras/flags (--ez UITesting true, --es START_SCREEN privacy). Use to select an app's existing UI-test/demo mode, mock backend, locale, or fixture without modifying it.</field>
    <field name="environment" type="object">Environment variables for this launch only (iOS simulator and device). Android has no per-process environment: the step fails with a capability error, never silently ignores it. Result includes "launch" echoing what was applied.</field>
    <field name="debug" type="bool">ONLY for debug-built apps (e.g. Flutter dev builds, Xcode debug builds) that need a debugger attached to run. Attaches debugserver, streams stdout/stderr to a log file; result has log_path. Do NOT use for release/App Store apps — they launch fine with debug: false.</field>
    <example>{"action": "open_app", "bundle_id": "com.apple.Preferences"}</example>
    <example>{"action": "open_app", "bundle_id": "com.apple.Preferences", "fresh": true}</example>
    <example>{"action": "open_app", "bundle_id": "com.example.app", "fresh": true, "arguments": ["-AppleLanguages", "(en)", "-UITesting"], "environment": {"APP_START_SCREEN": "privacy-settings"}}</example>
    <note>If open_app fails or the app disappears immediately after launch, the app has likely crashed. Do NOT retry or try alternative launch methods — start crash investigation instead. Use debug: true (or metrics_start with capture_logs: true) to capture device logs, then diagnose.</note>
  </action>

  <action name="tap">
    <field name="predicate" required="one-of"/>
    <field name="coords" required="one-of"/>
    <example>{"action": "tap", "predicate": {"text_contains": "Settings"}}</example>
  </action>

  <action name="double_tap">
    <example>{"action": "double_tap", "predicate": {"text": "Photo"}}</example>
  </action>

  <action name="two_finger_tap">
    <example>{"action": "two_finger_tap", "predicate": {"text": "Map"}}</example>
  </action>

  <action name="pinch">
    <field name="scale" type="float" default="2.0">Greater than 1.0 zooms in, less than 1.0 zooms out</field>
    <field name="velocity" type="float" default="1.0">Scale change per second</field>
    <example>{"action": "pinch", "predicate": {"text_contains": "Map"}, "scale": 0.5}</example>
  </action>

  <action name="long_press">
    <field name="predicate" required="yes"/>
    <field name="duration_ms" type="int" default="500"/>
    <example>{"action": "long_press", "predicate": {"text": "Item"}, "duration_ms": 1000}</example>
  </action>

  <action name="type">
    <field name="text" required="yes"/>
    <field name="predicate">Optional target element</field>
    <field name="clear_first" type="bool"/>
    <field name="dismiss_keyboard" type="bool" default="false"/>
    <example>{"action": "type", "text": "Hello", "predicate": {"type": "input"}, "clear_first": true}</example>
  </action>

  <action name="type_secret">
    Type a stored credential without ever exposing its value. secret_id names a credential saved in the app; its value is resolved from the keychain at run time and typed on-device - it never appears in the script, logs, results, or the model context. Use for passwords/tokens in login steps. Same field-targeting as type.
    <field name="secret_id" required="yes">Id of a stored credential (see list_secrets)</field>
    <field name="predicate">Optional target field to focus first</field>
    <field name="clear_first" type="bool"/>
    <field name="dismiss_keyboard" type="bool" default="false"/>
    <example>{"action": "type_secret", "secret_id": "test-account-password", "predicate": {"type": "input", "text_contains": "Password"}}</example>
  </action>

  <action name="clear">
    Clear a field's text without typing. With a predicate, focuses that field first; without one, clears the currently focused field.
    <field name="predicate">Optional target element</field>
    <example>{"action": "clear", "predicate": {"type": "input"}}</example>
  </action>

  <action name="swipe">
    Direction = finger movement. Use direction OR from_coords/to_coords.
    <field name="direction">up, down, left, right</field>
    <field name="distance">short (25%), medium (50%), full (75%)</field>
    <field name="from_coords" type="Coordinates"/>
    <field name="to_coords" type="Coordinates"/>
    <field name="duration_ms" type="int"/>
    <example>{"action": "swipe", "direction": "up", "distance": "medium"}</example>
  </action>

  <action name="scroll">
    Direction = semantic (where to look), not finger movement.
    <field name="direction" required="yes">down (look below), up (look above), left (look left), right (look right). All four directions are supported - use left/right for horizontal scrollviews (carousels, palettes, paging) instead of falling back to raw-coordinate swipe.</field>
    <field name="predicate" type="Predicate">Targets a specific scrollable container so the gesture lands inside it (e.g. {"type": "scrollview"} or {"parent_of": {"text": "Work"}}). Without it the gesture is applied at screen center - set this when multiple scrollviews share the screen (e.g. a horizontal palette above a vertical list) to avoid scrolling the wrong one.</field>
    <field name="to_element" type="TargetElement">{"predicate": {...}} names the element to scroll to. Add "fully_visible": true to keep scrolling until the whole element is on screen instead of stopping as soon as it matches - do this before tapping something, because a control half covered by a toolbar or the screen edge does not reliably accept a tap. Defaults to false. If scrolling cannot uncover the rest, the step still succeeds with whatever is showing.</field>
    <field name="max_scrolls" type="int" default="10"/>
    <field name="amount">small, page, full</field>
    <example>{"action": "scroll", "direction": "down", "to_element": {"predicate": {"text": "Privacy"}}, "max_scrolls": 10}</example>
    <example>{"action": "scroll", "direction": "down", "to_element": {"predicate": {"text": "General"}, "fully_visible": true}}</example>
    <example>{"action": "scroll", "direction": "right", "predicate": {"type": "scrollview"}}</example>
    <note>scroll with to_element returns "reached end of scrollable content" if the list ends before the element is found. If it returns "element not found after scrolling" instead, the list has more content — increase max_scrolls or call scroll again to continue searching.</note>
  </action>

  <action name="drag">
    <field name="from" type="TargetElement" required="one-of"/>
    <field name="from_coords" type="Coordinates" required="one-of"/>
    <field name="to_element" type="TargetElement" required="one-of"/>
    <field name="to_coords" type="Coordinates" required="one-of"/>
    <field name="duration_ms" type="int">Drag motion duration (default 500)</field>
    <field name="press_duration_ms" type="int">Hold before moving (for moving app icons, picking up list items)</field>
    <field name="hold_duration_ms" type="int">Hold at destination before release (useful for iOS drop zones that need a dwell)</field>
    <example>{"action": "drag", "from": {"predicate": {"text": "Item"}}, "to_element": {"predicate": {"text": "Trash"}}}</example>
    <example>{"action": "drag", "from": {"predicate": {"text": "App"}}, "to_element": {"predicate": {"text": "Folder"}}, "press_duration_ms": 500, "hold_duration_ms": 200}</example>
  </action>

  <action name="drag_path">
    <field name="points" type="array of {x, y, duration_ms}" required="true">Single-finger drag along a multi-point path. Each point's duration_ms is the time to move to it from the previous point. The first point is the touch-down location and its duration_ms is an optional initial press-hold (omit or 0 for none). Needs at least 2 points; every point after the first must have duration_ms > 0. Use this (not drag) for swipe-path gestures like unlock patterns, freeform draws, or curved scrolls.</field>
    <example>{"action": "drag_path", "points": [{"x": 100, "y": 400}, {"x": 150, "y": 300, "duration_ms": 150}, {"x": 300, "y": 500, "duration_ms": 300}]}</example>
    <example>{"action": "drag_path", "points": [{"x": 100, "y": 400, "duration_ms": 200}, {"x": 300, "y": 400, "duration_ms": 250}]}</example>
  </action>

  <action name="press_key">
    <field name="key" required="yes"/>
    <platform name="android">enter, tab, delete, escape, volume_up, volume_down, home, back, recent_apps, mute, power, play_pause, next, previous</platform>
    <platform name="ios">enter, tab, delete, home, volume_up, volume_down, power, recent_apps, action, camera_control. power (side button: lock/wake) and recent_apps (app switcher) need a simulator or an iPhone on iOS 27+; action and camera_control an iPhone on iOS 27+. No back key - use navigate back.</platform>
    <note>Dismiss keyboard: press_key enter (submits), tap Done/Cancel button, or Android press_key back.</note>
    <example>{"action": "press_key", "key": "enter"}</example>
  </action>

  <action name="toggle">
    <field name="predicate" required="yes"/>
    <field name="state" required="no">Desired state: "on" or "off". If omitted, always toggles. If set, skips when already correct.</field>
    <example>{"action": "toggle", "predicate": {"type": "switch", "text_contains": "Wi-Fi"}, "state": "on"}</example>
  </action>

  <action name="screenshot">
    <field name="file_path" required="yes">Directory to save</field>
    <field name="name">Filename without extension (default: screenshot_TIMESTAMP)</field>
    <example>{"action": "screenshot", "file_path": "/path/to/dir", "name": "login_screen"}</example>
    <returns>screenshot_path</returns>
  </action>

  <action name="navigate">
    <field name="target" required="yes">home, back, recent_apps</field>
    <platform name="ios">back taps the navigation bar's back button, or swipes in from the left edge on a screen without one. recent_apps opens the app switcher on a simulator or an iPhone on iOS 27+.</platform>
    <example>{"action": "navigate", "target": "home"}</example>
  </action>

  <action name="observe">
    <field name="include">ui_tree, screenshot, activity, installed_apps, ocr</field>
    <field name="context">native (default) or web</field>
    <field name="store_as" type="string">Store result in named variable</field>
    <field name="include_keyboard" type="bool" default="false"/>
    <field name="only_visible" type="bool" default="true">MUST be false when collecting data from scrollable lists/search results. MUST be true when interacting with elements — off-screen elements cannot be tapped.</field>
    <field name="compact" type="bool" default="false">Token-lean ui_tree: same elements as the full tree, formatted as flat [index] Type "label" #id [state] lines with coordinates and indentation removed (~2x fewer tokens). Use when selecting by id/index/text; keep false when you need coordinates or spatial layout.</field>
    <field name="filter">text_regex or bounds {"x","y","width","height"} to reduce output</field>
    <note>OCR (iOS only): returns text with tap coordinates, plus detected icons named by shape (shortlist of candidates, nearest first). Useful for system dialogs and custom-rendered apps missing from UI tree. include: ["screenshot"] without ui_tree attaches OCR text and icons automatically.</note>
    <example>{"action": "observe", "include": ["ui_tree"], "filter": {"text_regex": "Settings|Wi-Fi"}}</example>
  </action>

  <action name="audit">
    <note>Runs deterministic UI checks on the current native screen and returns findings plus an annotated screenshot (path under observations.native.screenshot, with red boxes labelled by element id). Findings are EVIDENCE, not conclusions (e.g. margins are 18px/34px, not "misaligned") - cross-check the annotated screenshot to decide which are real bugs. Checks: touch_target, clipping, alignment, spacing, safe_area, accessibility. Dense grids of tiny repeated controls (paint canvas, keyboard) are skipped to avoid noise.</note>
    <example>{"action": "audit"}</example>
  </action>

  <action name="wait_for">
    <field name="predicate">Required unless stable is true</field>
    <field name="stable" type="bool" default="false">Wait for UI to stop changing</field>
    <field name="timeout_ms" type="int" default="10000"/>
    <field name="poll_interval_ms" type="int" default="100">300 for stable mode</field>
    <note>Stable mode: use before screenshots/assertions after animations.</note>
    <example>{"action": "wait_for", "predicate": {"text": "Welcome"}, "timeout_ms": 5000}</example>
  </action>

  <action name="delay">
    A fixed pause, for test scripts that must hold a moment (a timer, a video). Not for driving a device: every step returns once its action is done, and a result to wait for is a wait_for on the element it should show, which returns as soon as that shows. A picker wheel turns with select_picker, not swipes and pauses.
    <field name="duration_ms" required="yes"/>
    <example>{"action": "delay", "duration_ms": 1000}</example>
  </action>

  <action name="if_exists">
    <field name="predicate" required="yes"/>
    <field name="then" type="[]Step" required="yes"/>
    <field name="else" type="[]Step"/>
    <example>{"action": "if_exists", "predicate": {"text": "Allow"}, "then": [{"action": "tap", "predicate": {"text": "Allow"}}]}</example>
  </action>

  <action name="repeat">
    Loop a body of steps. Set EXACTLY ONE of times/while/until/condition. Bodies nest (repeat inside repeat/if_exists and vice versa). The 0-based iteration counter is exposed to body steps as the variable repeat_index (restored to its prior value after the loop, so nested loops shadow correctly).
    <field name="times" type="string" required="one-of">Counted loop; string so \${param} survives substitution (e.g. "5" or "\${count}"). No safety cap.</field>
    <field name="while" type="Predicate" required="one-of">Loop while the predicate matches (re-checked before each iteration).</field>
    <field name="until" type="Predicate" required="one-of">Loop until the predicate matches (i.e. while it does NOT match).</field>
    <field name="condition" type="string" required="one-of">Host-JS expression, while-semantics: loop while it is truthy (e.g. "vars.retries &lt; 3"). Runs in the same VM as run_script/eval_script.</field>
    <field name="max_iterations" type="int">Safety cap for while/until/condition (default 100). Hitting the cap is a step FAILURE, so it participates in on_fail/retry. Ignored for times.</field>
    <field name="body" type="[]Step" required="yes">Steps run each iteration.</field>
    <example>{"action": "repeat", "times": "3", "body": [{"action": "tap", "predicate": {"text": "Increment"}}]}</example>
    <example>{"action": "repeat", "while": {"text": "Loading"}, "max_iterations": 20, "body": [{"action": "delay", "duration_ms": 500}]}</example>
    <example>{"action": "repeat", "condition": "vars.n &lt; 3", "body": [{"action": "eval_script", "script": "vars.n = (vars.n || 0) + 1"}]}</example>
  </action>

  <action name="kill_app">
    <field name="bundle_id" required="yes"/>
    <example>{"action": "kill_app", "bundle_id": "com.apple.mobilesafari"}</example>
  </action>

  <action name="set_location">
    <field name="lat" type="float" required="yes">-90 to 90</field>
    <field name="lon" type="float" required="yes">-180 to 180</field>
    <platform name="ios">All versions</platform>
    <platform name="android">Emulators all versions, real devices 12+ only</platform>
    <example>{"action": "set_location", "lat": 40.7128, "lon": -74.0060}</example>
  </action>

  <action name="reset_location">
    <example>{"action": "reset_location"}</example>
  </action>

  <action name="open_link">
    Opens a URL or deep link on the device. The OS routes custom schemes (myapp://path) to the registered app, so this jumps straight to a screen without navigating the UI. Use for deep-link entry points instead of tapping through the app.
    <field name="url" required="yes">Full URL or deep link, e.g. https://example.com or myapp://profile/42</field>
    <example>{"action": "open_link", "url": "myapp://profile/42"}</example>
    <example>{"action": "open_link", "url": "https://example.com"}</example>
  </action>

  <action name="fold">
    Opens or closes a foldable iOS simulator, or a foldable iPhone on iOS 27+. The step returns once the device has settled on its new screen, so the next observe, tap or screenshot already works on the screen in use, and the screen size changes with it. Closing moves the running app to the outer screen; opening moves it back to the inner one. Fails on any device that is not foldable. Re-observe after folding: element positions from before the fold are no longer valid.
    <field name="state" required="one of state or angle">closed (0 degrees), book (half open, about 100) or open (180)</field>
    <field name="angle" required="one of state or angle">Hinge angle in degrees, 0 to 180. The inner screen is in use from roughly 90 up. Wins when both are given.</field>
    <example>{"action": "fold", "state": "closed"}</example>
    <example>{"action": "fold", "angle": 90}</example>
  </action>

  <action name="set_permissions">
    Grants, revokes or resets an app's permissions without a prompt, so a test starts from a known state. Run it before open_app: changing a permission the app uses terminates it. iOS simulators and Android only; fails on physical iOS and cloud devices. On a simulator, camera, notifications, health, homekit, speech and userTracking cannot be set and are skipped. On Android, a permission the app does not request is skipped.
    <field name="bundle_id" required="yes">The app's bundle id or package name</field>
    <field name="permissions" required="yes">Map of name to allow, deny or unset (unset makes the app ask again). Names: all, location, camera, contacts, phone, microphone, bluetooth, storage, notifications, medialibrary, photos, calendar, reminders, sms, motion, health, homekit, speech, siri, userTracking. all is applied first, so {"all": "deny", "camera": "allow"} leaves only the camera granted.</field>
    <example>{"action": "set_permissions", "bundle_id": "com.example.app", "permissions": {"location": "allow", "notifications": "deny"}}</example>
  </action>

  <action name="select_picker">
    Turns a wheel to the row whose text matches: an iOS PickerWheel (date, time and custom pickers) or an Android NumberPicker (TimePicker, DatePicker in spinner mode). The runner turns the wheel and reads it back, so one step replaces a swipe-and-check loop. iOS matches a row exactly or as a leading whole word ("7" picks "7 o'clock"); Android matches the text or the same number ("7" picks "07"). Target the wheel itself (type PickerWheel or NumberPicker, with an index when a picker has several), not the picker container. Fails when no wheel sits under the target or no row matches. Not for Spinner menus or lists: tap those and then tap the option.
    <field name="predicate">The wheel; or use coords for a point inside it</field>
    <field name="value" required="yes">The row's text</field>
    <example>{"action": "select_picker", "predicate": {"type": "PickerWheel", "index": 1}, "value": "March"}</example>
    <example>{"action": "select_picker", "predicate": {"type": "NumberPicker", "index": 0}, "value": "7"}</example>
  </action>

  <action name="biometrics">
    Drives the simulated biometric sensor. iOS simulators: enroll or unenroll Face ID or Touch ID (the Simulator app's Features menu), and send one attempt that matches or fails to the app's biometric prompt. Android: send one fingerprint attempt that matches (an enrolled finger) or fails; enrolment is done in Settings on the device. A physical iPhone has no such switch. Enroll before open_app, and send match or nomatch while the app shows its prompt.
    <field name="state" required="yes">match, nomatch, enroll or unenroll</field>
    <field name="sensor">faceid (default on iOS) or touchid; fingerprint on Android</field>
    <example>{"action": "biometrics", "state": "enroll", "sensor": "faceid"}</example>
    <example>{"action": "biometrics", "state": "match"}</example>
    <example>{"action": "biometrics", "state": "nomatch", "sensor": "fingerprint"}</example>
  </action>

  <action name="rotate">
    Turns the device to an orientation: iOS simulators and iPhones (a foldable iPhone included), Android emulators and phones. The app in front decides whether its screen follows; one locked to portrait stays portrait. Android knows portrait and landscape only, so landscape-left and landscape-right both turn it to landscape. Steps after it measure against the new screen size.
    <field name="state" required="yes">portrait, landscape (same as landscape-left), landscape-right or portrait-upside-down</field>
    <example>{"action": "rotate", "state": "landscape"}</example>
    <example>{"action": "rotate", "state": "portrait"}</example>
  </action>

  <action name="siri">
    iOS only. Sends a voice command to Siri service on iOS devices. Auto-approves consent dialogs, captures Siri's response text, then dismisses the Siri UI.
    Use for triggering SiriKit intents and App Shortcuts registered by apps (media playback, messaging, banking shortcuts, etc.).
    The captured response is stored in "siri_response" and returned in the step result. If Siri asks a follow-up question, reformulate the prompt with more detail and call siri again.
    <field name="prompt" required="yes">Voice command text</field>
    <example>{"action": "siri", "prompt": "Search YouTube for cat videos"}</example>
    <example>{"action": "siri", "prompt": "Send an email to john@example.com via Gmail"}</example>
    <note>Check the app's siri field in the installed apps list (observe with include: installed_apps) to see which intents and activities it supports before calling siri.</note>
  </action>
</native-actions>

<host-scripting>
  Run short host-side JavaScript in an embedded VM (NOT on the device - this is separate from web execute_js). Use it to compute values, seed test data, or call a backend between UI steps. No filesystem, no require/import, no device access.

  <globals>
    vars (alias output) - the live DSL variable map. Read a value with vars.name; write one with vars.name = ... and it becomes visible to later \${name} substitution and to repeat condition expressions.
    http.get(url[, opts]) / .post / .put / .delete / .request(method, url[, opts]) - synchronous HTTP. opts = {headers: {..}, body: string|object, timeout_ms: n}. Object bodies are JSON-marshalled (Content-Type defaults to application/json). Returns {status, ok, headers, body}; parse body yourself with JSON.parse.
    console.log/info/warn/error - captured into the step result logs and forwarded to the app log.
    Built-ins JSON, Math, Date, String, Array are available.
  </globals>

  <action name="run_script">
    Execute a JS file. The .mob parser embeds the file content into "script" at parse time so the compiled DSL stays self-contained; raw JSON callers may instead pass an absolute "script_path" read at exec time.
    <field name="script" type="string" required="one-of">Embedded JS source.</field>
    <field name="script_path" type="string" required="one-of">Absolute path to a .js file (read at execution time).</field>
    <example>{"action": "run_script", "script": "var r = http.get('https://api.example.com/seed'); vars.seed_id = JSON.parse(r.body).id;"}</example>
  </action>

  <action name="eval_script">
    Evaluate an inline JS expression. The completion value is stored in store_as (if set) and also returned as the step's js_value.
    <field name="script" type="string" required="yes">JS expression/source.</field>
    <field name="store_as" type="string">Variable name to store the completion value under.</field>
    <example>{"action": "eval_script", "script": "vars.user_id = 'u-' + Date.now()"}</example>
    <example>{"action": "eval_script", "script": "1 + 1", "store_as": "two"}</example>
  </action>
</host-scripting>

<web-actions>
  Require select_web_context first. Add "context": "web" to actions. Always try native automation first.
  iOS physical devices only (no simulators). Android physical or emulator.

  <action name="select_web_context">
    <field name="page_id" type="int"/>
    <field name="url_contains" type="string"/>
    <field name="title_contains" type="string"/>
    <example>{"action": "select_web_context", "url_contains": "google.com"}</example>
  </action>

  <action name="tap/type/press_key/wait_for/if_exists">
    Same fields as native but use css_selector in predicate.
    <example>{"action": "tap", "context": "web", "predicate": {"css_selector": "button.submit"}}</example>
    <example>{"action": "type", "context": "web", "predicate": {"css_selector": "input#email"}, "text": "user@example.com", "clear_first": true}</example>
    Web press_key keys: enter, tab, delete, escape.
  </action>

  <action name="navigate">
    <field name="target" required="yes">The URL to load</field>
    <example>{"action": "navigate", "context": "web", "target": "https://example.com"}</example>
  </action>

  <action name="execute_js">
    <field name="script" required="yes"/>
    <field name="async" type="bool"/>
    <example>{"action": "execute_js", "script": "return document.title"}</example>
  </action>
</web-actions>

<assertions>
  <action name="assert_exists">
    <field name="predicate" required="yes"/>
    <field name="timeout_ms" type="int"/>
    <example>{"action": "assert_exists", "predicate": {"text": "Success"}, "timeout_ms": 3000}</example>
  </action>

  <action name="assert_not_exists">
    <field name="predicate" required="yes"/>
    <example>{"action": "assert_not_exists", "predicate": {"text": "Error"}}</example>
  </action>

  <action name="assert_count">
    <field name="predicate" required="yes"/>
    <field name="expected" type="int" required="yes"/>
    <example>{"action": "assert_count", "predicate": {"type": "cell"}, "expected": 5}</example>
  </action>

  <action name="assert_screen_changed">
    <field name="threshold_percent" type="int"/>
    <example>{"action": "assert_screen_changed", "threshold_percent": 15}</example>
    <note>Pattern: observe(screenshot) then action then delay then assert_screen_changed. Do NOT observe after the action — it resets the baseline.</note>
  </action>

  <action name="ai_assert">
    <field name="assert_prompt" required="yes"/>
    <field name="include" type="[]string" note="opt-in extra context: screenshot, ocr (iOS). UI tree + the source script are always included."/>
    <field name="timeout_ms" type="int" note="bounds the verdict (LLM/CLI reply), excluding context gathering. Default 60000."/>
    <field name="message" note="prefixes the failure reason"/>
    <example>{"action": "ai_assert", "assert_prompt": "the reply answers the user's question and is not an error", "include": ["screenshot"]}</example>
    <note>Judges a natural-language assertion with the user's configured agent — either an LLM API provider (direct call) or Claude Code (spawned, reports back via report_assertion). Use for non-deterministic content (AI/LLM output, dynamic feeds) where exact-match assertions don't work. Treat as a soft assertion — it is non-deterministic.</note>
  </action>
</assertions>

<metrics>
  <action name="metrics_start">
    <field name="types">system_cpu, system_memory, fps, network, battery, process (requires bundle_id). Default: system_cpu, system_memory.</field>
    <field name="interval_ms" type="int" default="1000"/>
    <field name="label" type="string"/>
    <field name="bundle_id" type="string">Required for process metrics</field>
    <field name="capture_logs" type="bool">Captures iOS syslog / Android logcat at Warning/Error level as JSONL</field>
    <field name="thresholds">{"cpu_high": 80, "fps_low": 30, "fps_jank": 20, "memory_growth_mb_min": 50, "memory_high": 85, "battery_drain_rate": 10}</field>
    <example>{"action": "metrics_start", "types": ["system_cpu", "fps"], "label": "login_flow"}</example>
    <example>{"action": "metrics_start", "capture_logs": true, "label": "debug_session"}</example>
  </action>

  <action name="metrics_stop">
    <field name="format">summary (default) or detailed</field>
    <returns>If capture_logs was enabled, includes logs_file path to JSONL.</returns>
    <example>{"action": "metrics_stop"}</example>
  </action>
</metrics>

<screen-recording>
  Captures screenshots continuously to verify transitional behavior (animations, transitions, loading).
  Confirm with user before using. Animations are non-deterministic — run multiple times for best coverage. Auto-stops on script exit.

  <action name="record_start">
    <field name="file_path">Output directory (default: auto-generated in temp)</field>
  </action>

  <action name="record_stop">
    <field name="file_path">Override output directory</field>
    <returns>recording_path, frame_count, transition_hints (anomalies: jump/flash/stutter/incoherent_motion with from_frame, to_frame, type, delta_percent, region, message)</returns>
    <note>transition_hints contains anomalous frame pairs (from_frame, to_frame). If transition_hints is empty, do not read any frames. If not empty, read only the flagged frame pairs. Read additional frames only if strictly necessary to investigate a flagged anomaly.</note>
  </action>
</screen-recording>

</device-automation-reference>
`;

const TESTING_REF = `<testing-reference>

<important>Read mobai://reference/device-automation to learn how to control devices before interacting with them.</important>

<file-model>
  Tests are .mob files on disk inside project directories. You work with them directly:
  - Use test_list_projects to discover project directories and their .mob files
  - Read .mob files directly from the project directory using filesystem tools
  - Create, edit, rename, and delete .mob files directly — MobAI watches for changes and updates the UI live
  - Use test_run to execute a test on a device — this is the only operation that requires MCP
</file-model>

<rules>
  <rule>Never ask the user for information you can get yourself — use observe, list_apps, get_ui_tree.</rule>
  <rule>Add wait_for before an interaction only when the PREVIOUS action may have changed the screen and the target might not be ready yet - after opening an app, navigating, a screen transition, opening a modal/sheet, scrolling, or submitting something that reloads. If the previous action left the same screen up (typing into a field, toggling a switch, tapping a control that stays put) the element is already there - skip wait_for. Never add it before the element you just asserted.</rule>
  <rule>Always use predicates over coordinates — predicates survive layout changes.</rule>
  <rule>Always prefer UI tree and OCR over screenshots for element discovery.</rule>
  <rule>Your first action must be observe — never ask the user first.</rule>
</rules>

<workflow-create>
  1. Call test_list_projects to find the project directory and existing tests
  2. Observe the current screen on the device
  3. Plan the test steps from the user's description
  4. Write the .mob file directly to the project directory
  5. Run the test with test_run
  6. Fix — if steps fail, read the error, observe the screen, edit the .mob file
  7. Re-run to verify fixes (max 3 retry cycles)
</workflow-create>

<workflow-fix>
  1. Read the .mob file from disk
  2. Analyze the error messages — they reference exact line numbers
  3. Reproduce — run a failing action via DSL to observe device state
  4. Edit the .mob file directly
  5. Re-run with test_run
</workflow-fix>

<error-fixes>
  "multiple elements found" — add disambiguators: type:button, type:cell, bounds:top_half, near "Label", or [index]
  "no element found" — usually timing: add wait_for before the failing line. If present, check text/type or add scroll
  "timeout" — increase timeout value or add a preceding wait_for
  Modifier-only predicates are valid: tap type:button, wait_for type:input, assert_exists type:switch near "Label"
</error-fixes>

<cross-platform>
  Keep common steps outside platform blocks. Wrap platform-specific alternatives in paired blocks:
  # android
  navigate back
  # end
  # ios
  tap ~"back"
  # end
</cross-platform>

<stop-conditions>
  Pause and tell the user when:
  - An error cannot be resolved after 3 attempts
  - The observed screen state does not match any expected state
  - A destructive action (uninstall, data deletion) would be required that was not requested
</stop-conditions>

<verification>
  Check before every response:
  1. Does every element interaction have a wait_for on the preceding line?
  2. Are predicates used instead of coordinates wherever possible?
  3. Did you observe the screen before acting?
</verification>

<mob-script-syntax>
  Each line = one test step.

  <actions>
    app "com.example.app"              — launch app
    app "com.example.app" fresh        — kill + launch for clean state
    app "com.example.app" fresh arg:"-UITesting" env:"APP_MODE=1" - launch args/env (repeatable; this launch only)
    kill_app "com.example.app"         — force-close app
    tap "Text"                          — tap by text
    tap "Field" near "Label"            — tap near another element
    tap "Edit" near "Profile" direction:below — near with direction
    tap "Item" [2]                      — tap Nth match (0-indexed)
    tap ~"partial"                      — partial text match
    tap /"^\\d+ items"/                  — regex match
    tap "Submit" type:button            — filter by type
    tap "Settings" bounds:top_half      — filter by region (top_half, bottom_half, left_half, right_half, center)
    tap "Cell" parent_of:"Submit"       — find parent containing child
    tap "Submit" enabled:true           — filter by enabled state
    tap "Tab" visible:true selected:false — filter by state
    tap 100,200                         — tap coordinates
    double_tap "Image"                  — double-tap element
    long_press "Message" duration:1500  — long-press (ms)
    type "Field" → "text"              — type into field
    type ~"Field" → "text"             — partial match field
    type "Field" → "text" clear        — clear first
    type "Field" → "text" keep_keyboard — keep keyboard open
    type_secret "Field" → "secret-id"  - type a stored credential (value never in script/logs)
    type_secret "secret-id"             - type credential into focused field
    swipe up|down|left|right            — swipe direction
    swipe up distance:full              — short/medium/full
    swipe up duration:500               — custom duration (ms)
    swipe 100,200 to 100,800            — coordinate swipe
    scroll down                         — scroll
    scroll down to "Element"            — scroll until visible
    scroll down to "Footer" max_scrolls:10 — limit attempts
    scroll right in type:scrollview     - target a specific container
    toggle "Wi-Fi" on|off              — toggle switch
    toggle type:switch near "Wi-Fi" on  — modifier-only
    drag "Item" to "Trash"             — drag element
    drag 100,200 to 300,400 duration:500 — coordinate drag
    drag "App" to "Folder" press_duration:500 hold_duration:200 — press-hold-move-hold-release
    drag_path 100,400 150,300:150 300,500:300 - multi-point path (X,Y:moveMs, first point's :ms = optional press-hold)
    wait_for "Element" timeout:5000     — wait for element
    wait_for type:button bounds:bottom_half timeout:3000 — modifier-only
    delay 1000                          — wait N ms
    wait_stable timeout:3000            — wait until the screen stops changing (a modal sliding in, a list settling) before the next step
    press_key home|back|enter           — hardware key
    navigate back|home                  — navigation shortcut
    two_finger_tap "Map"                — two-finger tap
    pinch "Map" scale:0.5               — pinch (scale <1 = zoom out, >1 = zoom in)
    pinch "Photo" scale:2.0             — pinch to zoom in
    hide_keyboard                       — dismiss keyboard
    copy_text "Field"                   — copy text from element
    paste_text                          - type the clipboard into the focused field
    set_location 40.7128,-74.0060       — simulate GPS location (lat,lon)
    reset_location                      — stop location simulation
    open_link "myapp://profile/42"      - open a URL or deep link (routes to the app)
    fold closed                         - open or close a foldable iOS simulator or iPhone: closed, book, open or degrees (fold 90)
    set_permissions com.app camera=allow - grant/revoke/reset app permissions: allow, deny, unset (sims, Android)
    select_picker type:PickerWheel [1] "March" - turn a picker wheel (iOS) or NumberPicker (Android) to the row's text; target the wheel, not its container
    biometrics match faceid             - match, nomatch, enroll, unenroll; faceid or touchid on iOS sims, fingerprint on Android (match/nomatch)
    rotate landscape                    - portrait, landscape, landscape-right, portrait-upside-down (iOS, Android)
    siri "Search YouTube for cats"      — invoke Siri with voice command (iOS only)
    observe                             — observe screen
    screenshot "dir"                    - save screenshot into dir (optional; filename auto)
  </actions>

  <assertions>
    assert_exists "Element"             — element is on screen
    assert_not_exists "Element"         — element is NOT on screen
    assert_exists "Header" bounds:top_right — with region filter
    assert_exists value:"hello"         — assert a field's entered value (exact); sees typed content, not placeholder
    assert_exists value_contains:"@mail" — assert a substring of the entered value
    assert_count "Cell" expected:5      — element count
    checkpoint "name"                   — mark checkpoint
  </assertions>

  <failure-handling>
    tap "Submit" on_fail:skip           — skip on failure
    tap "Submit" on_fail:retry retries:3 retry_delay:1000 — retry on failure
  </failure-handling>

  <metadata>
    # Comment text                      — section header
    # Tags: smoke, login               — tags for filtering
    # Device: iPhone 15                 — device filter
    # Timeout: 30000                    — global timeout (ms)
    # On-Fail: abort                    — abort or continue
    # Alerts: accept                    - auto-dismiss system alerts (permission prompts, crash dialogs); accept taps the allow-style button, dismiss the deny-style one. In-app dialogs are never touched.
    # Param: username                   — declare a parameter (no default)
    # Param: timeout = 5000             — declare with default value
  </metadata>

  <variables>
    \${name} substitution: use \${param_name} anywhere in a step line to reference a parameter or extracted value.
    Parameters declared via # Param: are available as \${name}. Extracted values (see extract below) are also available.
    Example:
      # Param: email
      # Param: password = secret123
      type "Email" → "\${email}"
      type "Password" → "\${password}"
  </variables>

  <extract>
    extract key from "Element"           — extract text from matched element into \${key}
    extract key from #AccessibilityID    — extract text by accessibility ID
    extract key from ~"partial" regex:"(\\d+)" — extract with regex capture group
    extract key screenshot               — save screenshot to disk, store path in \${key}
    extract key = "literal value"        — store a literal string in \${key}
    Extracted values are available as \${key} in subsequent steps and returned in the API response as "extracted" map.
    The optional regex: modifier applies a regex to the matched text; if it has a capture group, group 1 is stored.
  </extract>

  <platform-blocks>
    # ios / # android                   — open platform block
    # end                               — close block
    Lines outside blocks run on BOTH platforms.
    No nesting. Every open MUST have a matching # end.
  </platform-blocks>

  <conditionals>
    if_exists "Element" {
        tap "Element"
    } else {
        tap "Other"
    }
  </conditionals>

  <loops>
    repeat runs its brace body in a loop. Four forms; pick one:
      repeat 5 times { tap "Increment" }           - counted (literal or \${count})
      repeat \${count} times { ... }                 - count from a param/extract
      repeat while "Loading" { delay 500 }          - while a predicate matches (loops until it disappears)
      repeat until "Done" type:button { scroll down } - until a predicate appears
      repeat while "Loading" max:20 { ... }         - max:N overrides the safety cap (default 100)
      repeat while js:"vars.n < 3" { ... }          - loop while a host-JS expression is truthy
    The 0-based iteration number is available inside the body as \${repeat_index}.
    while/until/js loops fail the step if they hit the cap without resolving (so on_fail:retry etc apply). Bodies nest:
      repeat 3 times {
          if_exists "Ad" { tap "Close" }
      }
  </loops>

  <host-scripting>
    Run host-side JavaScript (an embedded VM, NOT device web JS). Compute values, seed data, or call a backend between steps.
      script "./scripts/seed.js"                    - run a JS file (path relative to this .mob file)
      eval "vars.user_id = 'u-' + Date.now()"       - run inline JS
      eval "1 + 1" store_as:two                     - store the result value in \${two}
    JS globals (nothing else - no filesystem, no require, no device):
      vars (alias output) - live DSL variables. vars.name reads; vars.name = ... writes and is visible to later \${name} and to repeat while js: conditions.
      http.get(url[, opts]) / .post / .put / .delete / .request(method, url[, opts]). opts = {headers, body, timeout_ms}. Object bodies are sent as JSON. Returns {status, ok, headers, body}; JSON.parse the body yourself.
      console.log/info/warn/error - shown under the step in the run results.
    Example: eval "var r = http.get('https://api.example.com/me'); vars.name = JSON.parse(r.body).name"
  </host-scripting>

  <run-includes>
    run "./path/to/other.mob"            — inline another .mob file at compile time
    run "./auth/login.mob" email="x@y" password="hunter2" — pass args; values overlay the target file's # Param: defaults
    run "/abs/path/to/file.mob"          — absolute path is allowed
    run "~/shared/login.mob"             — ~ expands to the user home directory
    Path is relative to the calling file's directory unless absolute. Args use key=value (no colon, no quotes around the key). Values may contain \${name} references that resolve from the caller's scope at execute time. The target file's extracts flow back into the caller's scope (flat namespace).
  </run-includes>
</mob-script-syntax>

<apis>
  Mobile apps can be turned into callable APIs by saving parameterized .mob scripts to the APIs directory.

  <directory>{MOBAI_DATA_DIR}/apis/ — global directory for API scripts. Each .mob file is a named API. Subdirectories are supported and become slash-separated names (e.g. apis/youtube/search.mob is callable as "youtube/search"). Resolves to ~/Library/Application Support/mobai/data/apis on macOS, %AppData%/mobai/data/apis on Windows, ~/.config/mobai/data/apis on Linux.</directory>

  <workflow-create-api>
    When the user asks to create an API from a mobile app flow:
    1. Observe the app and understand the flow
    2. Write a .mob script with # Param: declarations for inputs and extract actions for outputs
    3. Use app "bundle.id" fresh to ensure a clean start — the app may be left on any screen from a previous call
    4. Save it to {MOBAI_DATA_DIR}/apis/{name}.mob — flat (gmail-send.mob) or nested (gmail/send.mob)
    5. Test it with test_run using project_dir: {MOBAI_DATA_DIR}/apis/ and case_path: {name}.mob
    6. List available APIs:    GET  /api/v1/apis
       Call an API:            POST /api/v1/apis/run/{name}  with {"device_id": "...", "params": {...}}
       The {name} segment is the path inside apis/ minus the .mob extension.
       API runs do not persist results to .mobai/runs/ — only the extracted values come back in the response.
  </workflow-create-api>

  <example-api>
    # Search YouTube
    # Param: query
    siri "Search YouTube for \${query}"
    wait_for ~"\${query}" timeout:5000
    extract result from ~"\${query}"

    POST /api/v1/apis/run/youtube-search {"device_id":"X","params":{"query":"cats"}}
    → {"result": "cats"}
  </example-api>
</apis>

</testing-reference>
`;

const DEBUGGING_REF = `<debugging-reference>

<scope>
  Live debugging of an iOS app running on a connected device or booted simulator. Attach lldb, set breakpoints, inspect stack and variables, evaluate Swift/ObjC expressions, continue. Six MCP tools cover the full workflow.

  Requires: a debug-signed build of the app (debug provisioning profile with get-task-allow). App Store / TestFlight builds cannot be attached. iOS 17+ for physical devices. macOS host with Xcode installed.
</scope>

<workflow>
  Bps fire asynchronously when the user (or your execute_dsl) drives the UI. The agent observes via debug_state, not by waiting on debug_continue.

    1. debug_attach {device_id, bundle_id, breakpoints: ["File.swift:42"]}
    2. (trigger the action — usually via execute_dsl)
    3. debug_state {device_id, include_stack: true, include_vars: true}   // poll until state == "paused"
    4. debug_eval {device_id, expression: "po self.viewModel.user"}
    5. debug_step {device_id, direction: "continue"}                        // resume; fire-and-forget
    6. (loop 2-5 as needed)
    7. debug_detach {device_id}

  direction: "continue" is fire-and-forget. For deterministic line-stepping use "in" / "over" / "out" — those block (~ms) and return fresh stack + locals.
</workflow>

<tools>
  debug_attach — start a debug session.
    device_id (required), bundle_id OR pid (one required), breakpoints (optional [string]),
    stop_on_entry (optional bool, simulator only).

  debug_state — query the current session state.
    device_id (required), include_stack (bool, default false), include_vars (bool, default false), include_threads (bool, default false).
    Default returns just {state, breakpoints}. Stack, frame[0] locals, and the thread list are opt-in (each costs a round-trip; ~few seconds on physical hardware).

  debug_breakpoint — add or remove a breakpoint.
    device_id, action: "add" | "remove", spec (for add), id (for remove).

  debug_eval — evaluate a Swift/ObjC expression at the current pause.
    device_id, expression, frame_id (optional). Session must be paused.

  debug_step — advance the target.
    device_id, direction one of:
      "in" / "over" / "out" — block ~ms until next stop; return {state, breakpoints, stack, frame0_locals}.
      "continue"            — fire-and-forget; return {state, breakpoints}; poll debug_state for next stop.
    include_stack / include_vars (default true; ignored for "continue").

  debug_detach — end the session. kill (default false) terminates the debuggee.
</tools>

<breakpoint-specs>
  Three accepted forms. Prefer file:line for application code.

    "File.swift:42"             file:line (basename or absolute path)
    "Module.Type.method"        Swift demangled prefix (NO parameter signature, NO return type)
    "-[ClassName method:]"      ObjC method
    "swift_willThrow"           bare runtime symbol

  Caveats:
    - Release/optimized builds without DWARF return verified=false.
    - swift_willThrow / objc_exception_throw fire on EVERY internal Swift/ObjC throw — Apple frameworks throw constantly under the hood. Use only when actually hunting an uncaught error.
</breakpoint-specs>

<eval-expressions>
  debug_eval runs lldb expression --. Accepts ObjC++ syntax by default; Swift syntax when frame is in a Swift compile unit.

    p expr            evaluate, default-format
    po expr           call objects description
    frame variable    list all locals (no eval — fast)
    bt                full backtrace
    image lookup -n NAME   resolve a symbol name to module + addresses
</eval-expressions>

<state-machine>
  paused — debug_eval works; debug_continue resumes.
  running — debug_eval returns 409; debug_breakpoint still works for next hit.
  dead — exited or crashed. Detach and reattach.

  While the foreground app on a device is paused at a bp, UI input via execute_dsl tap/swipe blocks at WDA until you debug_continue.
</state-machine>

<common-failures>
  "lldb-dap not found" — install Xcode 15+.
  "device debugging requires iOS 17+" — physical-device path needs the on-device tunnel.
  "bundle is not installed on device" — install_app first with a debug-signed build.
  verified=false — symbol mangling mismatch or no debug info. Try image lookup -n NAME via debug_eval.
  "___lldb_unnamed_symbol_*" in stacks — dSYM not loaded. For device builds, run debug_eval "target symbols add /path/to/MyApp.app.dSYM".
</common-failures>

</debugging-reference>
`;
