<div align="center">

# Device Lab

**Mobile previews, performance metrics, and real Safari testing.**

![OpenCode 2.6.6+](https://img.shields.io/badge/OpenCode-2.6.6%2B-black)
![GUI contract 1.22](https://img.shields.io/badge/GUI%20contract-1.22-black)
![license: MIT](https://img.shields.io/badge/license-MIT-black)

</div>

Device Lab adds a mobile-preview panel to [OpenCode Desktop](https://opencode.ai/docs/). Emulate phones with CPU and network throttling, measure page performance, or drive real Safari in any available iOS Simulator model.

![Device Lab pane with a mobile travel demo, native controls, and live performance metrics](docs/device-lab.png)

## Install

```sh
opencode plugin add github:pasei-dev/opencode-device-lab#main
```

Approve the requested capabilities when OpenCode asks. Node.js 20+ must be on `PATH`, or set `DEVICE_LAB_NODE_BIN` to its executable. OpenCode does not run package lifecycle scripts, so installation downloads no browser or iOS runtime. No clone, symlink, or separate GUI step is needed.

On first emulation use, choose **Set up Chromium** and approve the Playwright download. Nothing downloads before that confirmation. Real Safari setup is separate and does not need Chromium.

## Use the panel

Open a session and run:

```text
/device-lab https://example.com
```

![Device Lab panel beside an untitled test session in OpenCode](docs/device-lab-session.png)

| Control | What it does |
| --- | --- |
| Emulate / iOS Simulator | Switch between Chromium emulation and real Safari. The badge beside the switch always says which engine is live. |
| Device | Choose an emulated iPhone or Pixel preset. |
| Rotate and frame | Switch orientation or show/hide the device frame. |
| CPU | Select normal speed or 4×/6× slowdown. |
| Network | Use full speed or 4G with 100 ms latency, 4 Mbps down, and 1 Mbps up. |
| Benchmark | Compare the median of three fresh loads with the previous run at the same settings. |
| Set up Chromium | Approve the one-time Playwright download required for emulation. |
| Simulator | One list of installed iOS Simulators, plus **Create Simulator…** for another model. |
| Preview | The Simulator’s own display, streamed into the panel. Click to tap, type to fill a focused field, scroll to swipe, and use the frame’s side buttons to press the device’s real volume, mute, and power keys. |

The panel supports navigation, tap, text, keys, scrolling, and PNG captures. Live metrics include TTFB, FCP, LCP, load time, cumulative layout shift, and horizontal overflow. The device frame shows the notch, Dynamic Island, or punch-hole cutout for the selected screen, and the status line names the engine, device, and cutout.

### Agent-controlled panel

With the session open in OpenCode Desktop, the agent can call `rune_device_lab_open` with a `url`. It opens the same transient Device Lab panel as the slash command and answers after the first frame is visible. It then calls `rune_device_lab_action` to drive that visible preview and its native controls; no separate headless browser or simulated typing is involved.

```json
{"url":"https://example.com","mode":"emulate","device":"mini"}
```

```json
{"action":"frame","image":false}
```

Preview actions include `frame`, `tap`, `text`, `key`, `button`, `scroll`, `back`, `forward`, `reload`, `benchmark`, `screenshot`, and `show`. In iOS Simulator mode, `button` takes a hardware name such as `volume-up`, `volume-down`, `mute`, or `power`. Frame results omit base64 image data by default; `image: true` returns an MCP image with metrics and navigation metadata. `screenshot` returns a PNG over MCP with its dimensions, URL, generation, mode, and Downloads filename, while preserving the Downloads copy. `frame`, `screenshot`, and `status` also return a `device` descriptor with the screen size, pixel ratio, orientation, cutout geometry, and safe-area insets. Tap coordinates use the frame’s coordinate space, so keep interactive UI clear of the cutout. Preview calls answer within 25 seconds so a slow page can be retried after the panel finishes. The session must be open in Desktop; subagent calls target its open ancestor or sibling session.

Native actions control the same pane:

| Action | Purpose |
| --- | --- |
| `status` | Read panel configuration, readiness, metrics, Simulator inventory, and download job progress. |
| `configure` | Change `mode`, `device`, `cpu`, `network`, `landscape`, `bare`, or `simulator` with `setting` and `value`. |
| `setup_chromium` / `cancel_chromium_setup` | Start or cancel the visible panel’s Chromium job. |
| `setup_ios` / `cancel_ios_setup` | Start or cancel the visible panel’s Simulator job with an Apple `deviceType` and explicit `download` boolean. |
| `close` | Close the transient panel and clean up its embed and companion. |

Setup calls return immediately because downloads can exceed the MCP limit. Mode and Simulator changes can also finish asynchronously. Poll `status` for the job state, phase, percentage when reported, installer detail, and final result. The native pane shows the same progress for both Chromium and iOS downloads. `setup_chromium` requires `download: true`; `setup_ios` requires an explicit boolean. A true download request also requires host permission, and the agent must ask you before requesting it. Opening and driving a preview never start a download.

Apple Simulator mode uses the configured Device Lab UDID when `simulator` is omitted or empty; an explicit UDID selects that installed device.

## Optional real Safari

Switch to **iOS Simulator**. If a Device Lab Simulator is already configured, the panel selects it and starts real Safari. Otherwise the Simulator picker lists every installed iOS Simulator. **Create Simulator…** in that picker selects a model from Apple’s catalog; an existing Device Lab device for that model is reused instead of duplicated, and a missing compatible runtime downloads only after your confirmation. Installed Simulators and the create action share one list, so there is no second device list to reconcile.

The Simulator runs headless behind the panel: its display surface streams into the pane at the Simulator’s own refresh rate, so clicking the preview taps the device, typing fills the focused field, and scrolling swipes. The body is Apple’s own chrome for the model, so the notch, corners, and button placement match the Simulator; a side button lights up and pushes out on hover, sinks when clicked, and sends the device’s real hardware key. No Simulator window is needed or opened. A Simulator that Device Lab booted stays booted for five idle minutes after you close the panel, so reopening it skips Safari’s cold start; set `DEVICE_LAB_SIMULATOR_IDLE_SHUTDOWN` to change those seconds. The plugin shuts the device down when OpenCode exits. Device Lab resolves `Simulator.app` under the active Xcode developer directory, any `/Applications/Xcode*.app` bundle, `/Applications`, or `/System/Applications`; on Xcode 27 hosts that ship DeviceHub instead, it opens DeviceHub. Set `DEVICE_LAB_SIMULATOR_APP` to override the app path, or `DEVICE_LAB_DEVELOPER_DIR` to override the Xcode developer directory. The `show` action reports a clear error when neither Apple app is installed.

Agents can perform the same flow with `configure` mode `ios`, `setup_ios`, and `status`, or use the plugin’s `device_lab_simulators`, `device_lab_install_ios`, and `device_lab_select_ios` tools. The server install tool accepts an Apple `deviceType` identifier and a `download` boolean. It must ask you before passing `download: true`.

Safari input happens in Apple Simulator. Metrics, benchmarks, CPU throttling, and network throttling remain emulation-only. The OpenCode server and Desktop app must run on the same Mac for Simulator setup and capture.

## Drive headlessly from a checkout

From a source checkout, the one-shot companion driver accepts an installed Simulator UDID:

```sh
node drive.js https://example.com \
  --mode ios \
  --simulator <udid> \
  --capture "$TMPDIR/device-lab-ios.png"
```

Actions run in order, stdout is one JSON object, and the companion starts and stops with the command. If Chromium is missing, emulation refuses to run until you explicitly pass `--download-browser`; the flag is the approval for that download. Run `node drive.js --help` for every option and action.

## Limits

- Device emulation uses Chromium, not WebKit. Its measurements are not Safari results.
- Real Safari supports the iPhone and iPad models in Apple’s device-type catalog when a compatible installed or approved downloadable runtime is available. Tap, typing, keys, and the side buttons go through SimulatorKit’s host HID, so the device sees them as its own input.
- `show` needs Apple’s Simulator app (bundled with Xcode) or, on Xcode 27 hosts, DeviceHub. The plugin cannot ship either app.
- Chromium and iOS runtime downloads are large and require explicit approval. Device emulation needs Chromium but no Xcode; real Safari needs an iOS runtime but no Chromium.
- Benchmark results vary with the host and network. Comparisons require matching settings.

## Development

```sh
npm ci
npm run setup
npm test
python3 scripts/verify-headless-recovery.test.py
node scripts/verify-package.js "$(command -v opencode)"
```

Optional Simulator setup from a checkout:

```sh
node setup-ios.js --list
node setup-ios.js --device-type com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro
node setup-ios.js --device-type com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro --download
```

The last command permits a large Apple runtime download. See [AGENTS.md](https://github.com/pasei-dev/opencode-device-lab/blob/main/AGENTS.md) for the Rune smoke, offline headless recovery, and live Safari verification gates.
