<div align="center">

# Device Lab

**Mobile previews, performance metrics, and optional real Safari testing.**

![OpenCode 1467+](https://img.shields.io/badge/OpenCode-1467%2B-black)
![Rune contract 1.22](https://img.shields.io/badge/Rune%20contract-1.22-black)
![license: MIT](https://img.shields.io/badge/license-MIT-black)

</div>

Device Lab adds a native mobile-preview panel to [OpenCode](https://github.com/anomalyco/opencode). Emulate phones with CPU and network throttling, measure page performance, or open a dedicated iPhone 13 mini in real Safari.

![Device Lab pane with a mobile travel demo, native controls, and live performance metrics](docs/device-lab.png)

## Install

The panel requires macOS, OpenCode 1467 or newer, and [Node.js](https://nodejs.org/) 20 or newer. On a fresh installation:

```sh
mkdir -p "$HOME/Developer"
git clone https://github.com/pasei-dev/opencode-device-lab.git "$HOME/Developer/opencode-device-lab"
cd "$HOME/Developer/opencode-device-lab"
npm ci
npm run setup
mkdir -p "$HOME/Library/Application Support/rune-opencode/plugins"
ln -s "$PWD/rune" "$HOME/Library/Application Support/rune-opencode/plugins/device-lab"
```

`npm run setup` downloads [Playwright](https://playwright.dev) Chromium. The symlink lets the plugin resolve the companion from the repository root.

> [!NOTE]
> Plugins are a startup key. Restart OpenCode after adding Device Lab and approve its `embeds` and `process` capability prompts.

## Use the panel

Open a session and run:

```text
/device-lab https://example.com
```

The panel stays beside the session while you inspect and interact with the page.

![Device Lab panel beside an untitled test session in OpenCode](docs/device-lab-session.png)

| Control | What it does |
| --- | --- |
| Device | Choose iPhone 13 mini, iPhone SE, iPhone 16 Pro, or Pixel 7. |
| Rotate and frame | Switch orientation or hide the hardware frame. |
| CPU | Select normal speed or 4×/6× slowdown. |
| Network | Use full speed or 4G with 100 ms latency, 4 Mbps down, and 1 Mbps up. |
| Benchmark | Compare the median of three fresh loads with the previous run at the same settings. |
| Apple Simulator | Switch between Chromium emulation and optional real Safari. |

The panel supports navigation, tap, text, keys, scrolling, and PNG captures. Live metrics include TTFB, FCP, LCP, load time, cumulative layout shift, and horizontal overflow.

## Drive it as an agent

With a page running on port 3000:

```sh
node drive.js http://127.0.0.1:3000 \
  --device mini --cpu 4 --network 4g \
  --action '{"action":"tap","x":30,"y":40}' \
  --action '{"action":"benchmark"}' \
  --capture "$TMPDIR/device-lab.jpg"
```

Actions run in order, stdout is one JSON object, and the companion starts and stops with the command. Run `node drive.js --help` for every option and action.

## Optional real Safari

Real Safari needs [Xcode](https://developer.apple.com/xcode/) and an Apple iOS runtime. Emulation does not. Only run the first command when you accept Apple's large runtime download:

```sh
npm run download:ios
npm run setup:ios
npm run verify:ios
npm run verify:ios:reload
npm run verify:ios:shutdown
npm run verify:ios:driver -- --capture "$TMPDIR/device-lab-ios.png"
```

`setup:ios` creates only `Device Lab — iPhone 13 mini` and records its UDID in `.simulator-id`. Select **Apple Simulator** in the panel; use **Open Simulator** for Safari input. Metrics, benchmarks, and throttling remain emulation-only.

Device Lab waits for the visible Safari tab to finish loading with a fresh document origin before returning a frame. The same check covers same-URL reloads and redirects.

## Limits

- The [Rune](https://github.com/anomalyco/opencode-rune) panel requires macOS and OpenCode 1467 or newer.
- Emulation uses Chromium, not WebKit. Its measurements are not Safari results.
- Real Safari supports one dedicated iPhone 13 mini. Tap and text input happen in Apple Simulator.
- Benchmark results vary with the host and network. Comparisons require matching settings.

## License

MIT. See [LICENSE](LICENSE).

## Development

```sh
npm ci
npm run setup
npm test
python3 scripts/verify-headless-recovery.test.py
```

See [AGENTS.md](AGENTS.md) for the Rune smoke, offline headless recovery, and optional Safari verification gates.
