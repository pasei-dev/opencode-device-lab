# Device Lab — working notes

Device Lab is an OpenCode Desktop panel plus a local Playwright companion. Device emulation is the default and needs no Xcode or iOS runtime. Apple Simulator is a separate opt-in mode for real Safari on any available iOS Simulator model.

## Commands

Run from `device-lab/`.

| Task | Command |
| --- | --- |
| Install plugin | `opencode plugin add github:pasei-dev/opencode-device-lab#main` |
| Install emulation | `npm install && npm run setup` |
| Test | `npm test` |
| Driver help | `node drive.js --help` |
| Standalone browser UI | `npm start` |
| Rune smoke | `PATH="$PWD/node_modules/.bin:$PATH" sh ../scripts/rune-plugin-smoke.sh /Applications/OpenCode.app/Contents/MacOS/OpenCode rune` |
| Same-URL Safari | `npm run verify:ios:reload` |
| Interrupted Safari | `npm run verify:ios:shutdown` |
| Verifier parser tests | `python3 scripts/verify-headless-recovery.test.py` |
| Installed package | `node scripts/verify-package.js "$(command -v opencode)"` |

The package server plugin manages package-root companions for the Desktop panel. Node.js 20+ must be on `PATH`, or `DEVICE_LAB_NODE_BIN` must name its executable; never spawn the companion with OpenCode's own `process.execPath`. The driver manages its own companion. The Rune development harness uses `--plugin-dir` and the legacy GUI launch path. Use `npm start` only for the standalone browser UI.

OpenCode suppresses package lifecycle scripts, and Git preparation can run an inner npm install when lifecycle scripts are present. Do not add `postinstall`, `prepare`, `build`, or `install` scripts. Chromium status is read-only; manual UI setup requires confirmation, MCP setup requires host permission, and the driver requires `--download-browser`. Companion launch is lazy so missing Chromium never blocks iOS mode or status/setup APIs.

## Drive a page as an agent

For a one-shot headless run, use the driver; do not leave a manual server running. Actions run in order, navigation waits for a stable frame, the final frame is always returned, and stdout is one JSON object. To drive the visible Desktop panel instead, call `rune_device_lab_open` and then `rune_device_lab_action` from a session open in Desktop; these window MCP tools reuse the same session companion and embed. Native actions `status`, `configure`, `setup_chromium`, `cancel_chromium_setup`, `setup_ios`, `cancel_ios_setup`, and `close` control the same pane without simulated clicks. Setup returns immediately; poll `status` for job progress. Downloads require explicit user approval and host permission. `frame` with `image: true` returns visual evidence and metrics; `screenshot` returns PNG bytes and metadata over MCP as well as saving the Downloads copy. The native pane shows phase and percentage progress for both download types.

```sh
node drive.js http://127.0.0.1:3000 \
  --device mini --cpu 4 --network 4g \
  --action '{"action":"tap","x":30,"y":30}' \
  --action '{"action":"text","text":"hello"}' \
  --action '{"action":"key","key":"Enter"}' \
  --action '{"action":"benchmark"}' \
  --action '{"action":"screenshot"}' \
  --capture "$TMPDIR/device-lab.jpg"
```

Run `node drive.js --help` for every option and action. It supports frames, tap, text, keys, hardware buttons (`button {"name":"volume-up"}` in iOS mode), scroll, back/forward, reload, waits, benchmarks, screenshots and Simulator opening. Use the returned metrics and capture rather than guessing from source. For real Safari, pass `--mode ios --simulator <udid>` with any available installed device. If emulation reports missing Chromium, rerun with `--download-browser` only after explicit approval.

In OpenCode, `/device-lab http://127.0.0.1:3000` opens and loads a panel. **Emulate** is Chromium with the phone presets and CPU/network controls. **iOS Simulator** is real Safari on Apple's Simulator. One Simulator picker lists installed devices and a **Create Simulator…** entry; a model that is already set up is reused, not duplicated, and a missing runtime asks first. The Simulator's display streams into the pane at its own refresh rate; a click taps the device, typing fills the focused field, scrolling swipes, and the frame's side buttons send the device's real volume, mute, and power keys, so no Simulator window is needed. The server plugin also registers `device_lab_simulators`, `device_lab_install_ios`, and `device_lab_select_ios` agent tools. The window plugin registers `device_lab_open` and `device_lab_action` on Desktop's `rune` client MCP server, exposed as `rune_device_lab_open` and `rune_device_lab_action`; open waits for the first visible frame, preview actions drive the same embed with correlated request IDs and a 25-second timeout, and native actions share the panel state. `frame`, `screenshot`, and `status` report a `device` descriptor with the cutout and safe-area insets; tap coordinates use the frame's coordinate space.

## Optional Apple Simulator

Plugin distribution needs no admin changes; local host repairs are not setup steps. Ask before downloading Chromium or an iOS runtime. Chromium UI setup requires confirmation; the driver requires `--download-browser`. iOS UI setup requires model selection and confirmation. Agent install tools must ask before passing `download: true` or requesting setup with `download: true`. `npm run download:ios` and `node setup-ios.js --download` are explicit, large Xcode downloads; normal package installation, companion startup, mode switches and tests never invoke browser or iOS downloads.

```sh
node setup-ios.js --list
node setup-ios.js --device-type com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro
npm run verify:ios
npm run verify:ios:reload
npm run verify:ios:shutdown
npm run verify:ios:driver -- --capture "$TMPDIR/device-lab-ios.png"
```

A booted Device Lab Simulator stays warm for `DEVICE_LAB_SIMULATOR_IDLE_SHUTDOWN` seconds (default 300) after its last panel closes, because Safari's cold start dominates the first frame; `shutdownSimulator` stops only a booted device whose name starts with `Device Lab — `. `setup-ios.js` creates or reuses a Device Lab device of the requested model and records only its UDID in `.simulator-id`. Existing devices and runtimes are never deleted. `DEVICE_LAB_SIMULATOR_ID_FILE` overrides that file path for isolated tests; tests use a nonexistent scratch path so a configured production Simulator is never booted. `DEVICE_LAB_XCRUN` overrides the executable for hermetic inventory/launch tests; the headless harness uses a logging fake that rejects everything except read-only inventory. `simulator-app.js` resolves the GUI host from `DEVICE_LAB_SIMULATOR_APP`, the active developer directory (`DEVICE_LAB_DEVELOPER_DIR` or `xcode-select -p`), Xcode bundles, and the standard application folders, falling back to DeviceHub on Xcode 27 hosts; `DEVICE_LAB_OPEN` overrides the launcher for tests. Safari input happens in Apple Simulator. Metrics, benchmarks and throttling are emulation-only; do not invent them for iOS mode. Simulator RPCs target the Desktop's local server, not a remote host. `devices.js` owns preset and simulator cutout geometry and safe-area insets; keep the panel, the MCP descriptor, and the screenshot tests consistent with it.

## Done when

`npm test`, `python3 scripts/verify-headless-recovery.test.py`, and `node scripts/verify-package.js "$(command -v opencode)"` pass, and the Rune smoke reports `Dev, On` with no Home warnings. For UI changes, also run the headless recovery check below; it exercises both mode controls at three widths. For iOS changes, run all five live Safari checks below when the optional runtime is configured. The package gate uses a scratch Git commit and fresh OpenCode roots; its fake installer only logs and links a scratch wrapper to an existing browser, so it never downloads Chromium or an iOS runtime.

## Feedback loop

- Installed package: run `node scripts/verify-package.js "$(command -v opencode)"` after changing exports, package files, RPC, or setup flow. It copies the current worktree to a scratch Git commit, installs with fresh OpenCode roots, checks server/GUI/RPC registration, exercises rejected and approved browser jobs with a fake CLI, and launches emulation through a scratch wrapper around an existing browser. It never downloads Chromium or an iOS runtime.
- Native recovery, headless: after `npm install && npm run setup`, run `python3 scripts/verify-headless-recovery.py --opencode "$(command -v opencode)"` from `device-lab/`. A complete trusted OpenCode engine and CEF cache must already exist locally (or pass `--engine-root`); the script copies them, removes the scratch copy after an otherwise clean cleanup, and refuses external proxy traffic rather than downloading. It uses the pristine plugin and companion, never focuses the visible app, and prints its preserved artifact directory. Exit 0 requires the empty-Simulator state, switch-back metrics, three widths, an untouched Simulator during the panel flow, offline/source integrity and cleanup; exit 1 is failure or interruption and exit 2 is usage. The Simulator ID file is an isolated nonexistent scratch path, and a scratch `xcrun` fake returns empty inventory while rejecting all non-inventory commands, so production configuration and devices are never read or booted.
- iOS pane, with the optional runtime configured: `npm run verify:ios:pane` opens one preview through a managed companion, requires at least two streamed frames across an appearance change, taps the fixture and types into it and checks the rendered pixel colours, and fetches the chrome manifest with its screen mask, a corner asset and a side button's normal and pressed artwork, then presses that button and waits for the Simulator's own screen to change. It uses the configured Simulator, leaves its appearance light, and stops nothing but its own companion.
- Real Safari, with the optional runtime configured: `npm run verify:ios` blocks the fixture's load event for 20 seconds, then checks the Safari request, PNG geometry and a red center pixel. `npm run verify:ios:reload` holds the exclusive lease across two same-URL loads with a loading unrelated tab and a trailing-slash redirect, probes a competing process, and requires a fresh origin on the navigated tab and the expected colors. `npm run verify:ios:shutdown` interrupts a stalled driver and requires exit 130 within 20 seconds, restored device state and a released lease. `npm run verify:ios:driver -- --capture "$TMPDIR/device-lab-ios.png"` checks the agent JSON boundary and preserves a PNG for visual inspection. All use the configured device without `show` or window focus; confirm `xcrun simctl list devices booted` is empty and no `device-lab-ios-*` or `device-lab-verify-ios-*` temporary directories remain.
- The host can report two session-header overflows and an intentional 4 pt `side-region-clip` elevation bleed with an open side panel. The script records these separately; Device Lab-pathed warnings and toolbar overflow are failures.

## Layout

`index.js` registers the server plugin's RPC methods and agent tools. `rpc.js` defines their shared contract. `runtime.js` owns package-root and Node executable selection. `companion.js` owns package-root companion processes. `browser.js` owns read-only Chromium status and explicitly approved installation. `simulator.js` owns model/runtime inventory, selection and creation. `simulator-app.js` owns finding and launching Apple's Simulator or DeviceHub GUI. `devices.js` owns screen presets, cutout geometry, safe-area insets, and their descriptors. `jobs.js` owns pollable installation jobs. `progress.js` parses streamed installer output into job phase/percentage updates. `rune/init.js` owns native controls, panel lifecycle, download progress rows, and the agent-facing window MCP tools. `client.js` owns the embedded canvas, input, and agent result acknowledgements. `server.js` owns the local API and companion cleanup. `drive.js` is the agent driver boundary. `ios.js` owns the selected Simulator lease and cleanup. `png.js` validates Safari PNGs and JPEG frames and reads their dimensions. `frames.js` compiles and drives `native/frames.m`, which reads the Simulator's display IOSurface and emits length-prefixed JPEG frames; `native.js` builds both native helpers once per source revision into a scratch cache. `input.js` drives `native/input.m`, the host-HID helper behind taps, drags, text, keys and hardware buttons. `chrome.js` reads Apple's DeviceKit chrome bundles and the device types' framebuffer masks, and serves them as a manifest plus PNG assets, including each side button's normal and pressed artwork and its HID usage page and usage. `wir.js` owns temporary Safari tab navigation and load inspection. `scripts/verify-package.js` owns the isolated installed-package gate.

## Boundaries

Never change `/Library` ownership, group membership, Simulator images, devices or runtimes without explicit approval. Tests and emulation must work without `.simulator-id` or an iOS download. Never run a Chromium or iOS runtime download in tests; use the scratch executable/installer overrides and fakes.
