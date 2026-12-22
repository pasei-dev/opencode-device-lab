# Device Lab — working notes

Device Lab is a Rune panel plus a local Playwright companion. Device emulation is the default and needs no Xcode or iOS runtime. Apple Simulator is a separate opt-in mode for real Safari on one dedicated iPhone 13 mini.

## Commands

Run from `device-lab/`.

| Task | Command |
| --- | --- |
| Install emulation | `npm install && npm run setup` |
| Test | `npm test` |
| Driver help | `node drive.js --help` |
| Standalone browser UI | `npm start` |
| Rune smoke | `sh ../scripts/rune-plugin-smoke.sh /Applications/OpenCode.app/Contents/MacOS/OpenCode rune` |
| Same-URL Safari | `npm run verify:ios:reload` |
| Interrupted Safari | `npm run verify:ios:shutdown` |
| Verifier parser tests | `python3 scripts/verify-headless-recovery.test.py` |

Rune and the driver manage the companion themselves. Use `npm start` only for the standalone browser UI.

## Drive a page as an agent

Use the one-shot driver; do not leave a manual server running. Actions run in order, navigation waits for a stable frame, the final frame is always returned, and stdout is one JSON object.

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

Run `node drive.js --help` for every option and action. It supports frames, tap, text, keys, scroll, back/forward, reload, waits, benchmarks, screenshots and Simulator opening. Use the returned metrics and capture rather than guessing from source.

In OpenCode, `/device-lab http://127.0.0.1:3000` opens and loads a panel. **Device emulation** contains the phone presets and CPU/network controls. **Apple Simulator** is not a device preset; it uses real Safari and requires **Open Simulator** for interaction.

## Optional Apple Simulator

Plugin distribution and emulation need no admin changes; local host repairs are not setup steps. Ask before downloading a runtime. `npm run download:ios` is an explicit, large Xcode download; normal setup, emulation and tests never invoke it. After installing a runtime through that command or Xcode → Settings → Components:

```sh
npm run setup:ios
npm run verify:ios
npm run verify:ios:reload
npm run verify:ios:shutdown
npm run verify:ios:driver -- --capture "$TMPDIR/device-lab-ios.png"
```

`setup:ios` creates only `Device Lab — iPhone 13 mini` and records its UDID in `.simulator-id`. `DEVICE_LAB_SIMULATOR_ID_FILE` overrides that file path for isolated tests; tests use a nonexistent scratch path so a configured production Simulator is never booted. Safari input happens in Apple Simulator. Metrics, benchmarks and throttling are emulation-only; do not invent them for iOS mode.

## Done when

`npm test` and `python3 scripts/verify-headless-recovery.test.py` pass, and the Rune smoke reports `Dev, On` with no Home warnings. For UI changes, also run the headless recovery check below; it exercises both mode controls at three widths. For iOS changes, run all four live Safari checks below when the optional runtime is configured.

## Feedback loop

- Native recovery, headless: after `npm install && npm run setup`, run `python3 scripts/verify-headless-recovery.py --opencode "$(command -v opencode)"` from `device-lab/`. A complete trusted OpenCode engine and CEF cache must already exist locally (or pass `--engine-root`); the script copies them, removes the scratch copy after an otherwise clean cleanup, and refuses external proxy traffic rather than downloading. It uses the pristine plugin and companion, never focuses the visible app, and prints its preserved artifact directory. Exit 0 requires the exact error, switch-back metrics, three widths, offline/source integrity and cleanup; exit 1 is failure or interruption and exit 2 is usage. The Simulator ID file is an isolated nonexistent scratch path, so production configuration is never read or booted.
- Real Safari, with the optional runtime configured: `npm run verify:ios` blocks the fixture's load event for 20 seconds, then checks the Safari request, PNG geometry and a red center pixel. `npm run verify:ios:reload` holds the exclusive lease across two same-URL loads with a loading unrelated tab and a trailing-slash redirect, probes a competing process, and requires a fresh origin on the navigated tab and the expected colors. `npm run verify:ios:shutdown` interrupts a stalled driver and requires exit 130 within 20 seconds, restored device state and a released lease. `npm run verify:ios:driver -- --capture "$TMPDIR/device-lab-ios.png"` checks the agent JSON boundary and preserves a PNG for visual inspection. All use only the dedicated device without `show` or window focus; confirm `xcrun simctl list devices booted` is empty and no `device-lab-ios-*` or `device-lab-verify-ios-*` temporary directories remain.
- The host can report two session-header overflows and an intentional 4 pt `side-region-clip` elevation bleed with an open side panel. The script records these separately; Device Lab-pathed warnings and toolbar overflow are failures.

## Layout

`rune/init.js` owns native controls and panel lifecycle. `client.js` owns the embedded canvas and input. `server.js` owns the local API and companion cleanup. `drive.js` is the agent boundary. `ios.js` owns the dedicated Simulator lease and cleanup. `wir.js` owns temporary Safari tab navigation and load inspection.

## Boundaries

Never change `/Library` ownership, group membership, or Simulator images without explicit approval. Tests and emulation must work without `.simulator-id` or an iOS download.
