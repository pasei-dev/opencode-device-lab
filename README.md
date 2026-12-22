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
| Device | Choose an emulated iPhone or Pixel preset. |
| Rotate and frame | Switch orientation or hide the hardware frame. |
| CPU | Select normal speed or 4×/6× slowdown. |
| Network | Use full speed or 4G with 100 ms latency, 4 Mbps down, and 1 Mbps up. |
| Benchmark | Compare the median of three fresh loads with the previous run at the same settings. |
| Set up Chromium | Approve the one-time Playwright download required for emulation. |
| Apple Simulator | Switch between Chromium emulation and real Safari. |
| Set up iOS | Choose any Apple iOS Simulator model and install it if needed. |

The panel supports navigation, tap, text, keys, scrolling, and PNG captures. Live metrics include TTFB, FCP, LCP, load time, cumulative layout shift, and horizontal overflow.

### Agent-controlled panel

With the session open in OpenCode Desktop, the agent can call `rune_device_lab_open` with a `url`. It opens the same transient Device Lab panel as the slash command and answers after the first frame is visible. It then calls `rune_device_lab_action` to drive that visible preview; no separate headless browser or simulated typing is involved.

```json
{"url":"https://example.com","mode":"emulate","device":"mini"}
```

```json
{"action":"frame","image":false}
```

Actions include `frame`, `tap`, `text`, `key`, `scroll`, `back`, `forward`, `reload`, `benchmark`, `screenshot`, and `show`. Frame results omit base64 image data by default; `image: true` returns an MCP image. Calls answer within 25 seconds so a slow page can be retried after the panel finishes. The session must be open in Desktop; subagent calls target its open ancestor or sibling session.

These tools never download Chromium or an iOS runtime. Apple Simulator mode uses the configured Device Lab UDID when `simulator` is omitted or empty; an explicit UDID selects that installed device. Downloads still require the separate setup flows below.

## Optional real Safari

Choose **Apple Simulator → Set up iOS**, select a model from Apple’s device-type catalog, and confirm. The catalog remains available when no runtime is installed. Device Lab creates and selects a Simulator with that model. If a compatible runtime is missing, Apple’s large iOS runtime downloads only after your confirmation. Installed Simulators appear in the panel’s Simulator selector.

Agents can use the plugin’s `device_lab_simulators`, `device_lab_install_ios`, and `device_lab_select_ios` tools. The install tool accepts an Apple `deviceType` identifier and a `download` boolean. It must ask you before passing `download: true`.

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
- Real Safari supports the iPhone and iPad models in Apple’s device-type catalog when a compatible installed or approved downloadable runtime is available. Tap and text input happen in Apple Simulator.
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
