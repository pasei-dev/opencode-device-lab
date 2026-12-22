import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { shutdownSimulator } from "./simulator.js";
import { nodeBin } from "./runtime.js";

const here = dirname(fileURLToPath(import.meta.url));
const profiles = { mini: [375, 812], se: [375, 667], pro: [402, 874], pixel: [412, 915] };
const downloads = resolve(process.env.DEVICE_LAB_DOWNLOADS || join(homedir(), "Downloads"));
const actions = ["frame", "tap", "text", "key", "button", "scroll", "back", "forward", "reload", "wait", "benchmark", "screenshot", "show"];
const empty = new Set(["frame", "back", "forward", "reload", "benchmark", "screenshot", "show"]);
// The Simulator takes its own taps, typing, keys, side buttons and scrolling.
const safari = new Set(["frame", "wait", "screenshot", "show", "tap", "text", "key", "button", "scroll"]);
const navigating = new Set(["tap", "text", "key", "scroll", "back", "forward", "reload"]);
const pause = ms => new Promise(done => setTimeout(done, ms));

const usage = `Device Lab drive: load a page in Device Lab, run actions, print one JSON result.

Usage:
  node drive.js <http(s)://url> [options]

Options:
  --mode emulate|ios      Engine to drive (default: emulate).
  --device mini|se|pro|pixel
                          Emulated device (default: mini).
  --simulator <udid>      Installed Apple Simulator (default: configured device).
  --cpu 1|4|6             CPU throttling (default: 1).
  --network native|4g     Network throttling (default: native).
  --landscape             Turn the emulated device sideways.
  --download-browser     Explicit approval for a large Playwright Chromium
                          download; emulation only (default: false).
  --action '<json>'       Action to run in order; repeat the flag to chain.
  --capture <path>        Also write the final frame there (JPEG, or PNG for iOS).
  --help                  Print this help and exit.

Actions:
  frame, tap {"x":30,"y":40}, text {"text":"mini"}, key {"key":"Enter"},
  button {"name":"volume-up"}, scroll {"dy":-400}, back, forward, reload,
  wait {"ms":500}, benchmark, screenshot, show. A flat object such as
  {"action":"tap","x":30,"y":40} works too.

The iOS runtime and its download are optional and only needed for --mode ios.
Use --simulator with any available device UDID. That mode accepts frame, tap,
text, key, button, scroll, wait, screenshot and show; benchmarks and throttling
need --mode emulate.

Output: one JSON object with ok, mode, width, height, results, frame and, with
--capture, capture.`;

let companion;
let closing = false;

async function close(code) {
    if (closing) return;
    closing = true;
    if (companion) await stop(companion).catch(() => {});
    process.exit(code);
}
process.once("SIGINT", () => close(130));
process.once("SIGTERM", () => close(143));

function invalid(message) {
    const error = Error(message);
    error.usage = true;
    return error;
}

function parse(argv) {
    const options = {
        mode: "emulate", device: "mini", simulator: "", cpu: "1", network: "native",
        landscape: false, downloadBrowser: false, capture: "", actions: [], rest: [], help: false,
    };
    for (let index = 0; index < argv.length; index++) {
        const argument = argv[index];
        if (argument === "--help") {
            options.help = true;
        } else if (argument === "--landscape") {
            options.landscape = true;
        } else if (argument === "--download-browser") {
            options.downloadBrowser = true;
        } else if (!argument.startsWith("--")) {
            options.rest.push(argument);
        } else {
            if (!["--mode", "--device", "--simulator", "--cpu", "--network", "--action", "--capture"].includes(argument))
                throw invalid(`Unknown option ${argument}. Run --help.`);
            const value = argv[++index];
            if (value === undefined) throw invalid(`${argument} needs a value.`);
            if (argument === "--action") options.actions.push(value);
            else if (argument === "--capture") options.capture = value;
            else options[argument.slice(2)] = value;
        }
    }
    return options;
}

function shapeOf(name, fields, [width, height]) {
    if (empty.has(name)) {
        const extra = Object.keys(fields);
        if (extra.length) throw invalid(`${name} takes no fields, not ${extra.join(", ")}.`);
        return {};
    }
    if (name === "tap") {
        const { x, y, ...extra } = fields;
        if (Object.keys(extra).length) throw invalid(`tap takes only x and y, not ${Object.keys(extra).join(", ")}.`);
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw invalid("tap needs numeric x and y.");
        if (x < 0 || y < 0 || x >= width || y >= height)
            throw invalid(`tap must be inside the ${width}x${height} viewport.`);
        return { x, y };
    }
    if (name === "text") {
        const { text, ...extra } = fields;
        if (Object.keys(extra).length) throw invalid(`text takes only text, not ${Object.keys(extra).join(", ")}.`);
        if (typeof text !== "string" || !text.length || text.length > 4000)
            throw invalid("text needs 1 to 4000 characters.");
        return { text };
    }
    if (name === "key") {
        const { key, ...extra } = fields;
        if (Object.keys(extra).length) throw invalid(`key takes only key, not ${Object.keys(extra).join(", ")}.`);
        if (typeof key !== "string" || !key.trim() || key.length > 32)
            throw invalid("key needs a name up to 32 characters.");
        return { key };
    }
    if (name === "button") {
        const { name: button, ...extra } = fields;
        if (Object.keys(extra).length) throw invalid(`button takes only name, not ${Object.keys(extra).join(", ")}.`);
        if (typeof button !== "string" || !button.trim() || button.length > 32)
            throw invalid("button needs a hardware button name such as mute or volume-up.");
        return { name: button };
    }
    if (name === "scroll") {
        const { dy, ...extra } = fields;
        if (Object.keys(extra).length) throw invalid(`scroll takes only dy, not ${Object.keys(extra).join(", ")}.`);
        if (!Number.isFinite(dy) || Math.abs(dy) > 10000)
            throw invalid("scroll needs a dy number from -10000 to 10000.");
        return { dy };
    }
    const { ms, ...extra } = fields;
    if (Object.keys(extra).length) throw invalid(`wait takes only ms, not ${Object.keys(extra).join(", ")}.`);
    if (!Number.isInteger(ms) || ms < 0 || ms > 60000) throw invalid("wait needs whole ms from 0 to 60000.");
    return { ms };
}

function action(text, viewport, mode) {
    let value;
    try {
        value = JSON.parse(text);
    } catch {
        throw invalid(`--action is not JSON: ${text}`);
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("--action needs a JSON object.");
    let name;
    let fields;
    if (typeof value.action === "string" || typeof value.name === "string") {
        name = typeof value.action === "string" ? value.action : value.name;
        fields = { ...value };
        delete fields.action;
        delete fields.name;
    } else {
        const entries = Object.entries(value);
        if (entries.length !== 1)
            throw invalid('Name one action per --action, such as {"screenshot":{}} or {"action":"screenshot"}.');
        [name] = entries[0];
        fields = entries[0][1];
        if (!fields || typeof fields !== "object" || Array.isArray(fields))
            throw invalid(`Give ${name} a JSON object of fields.`);
    }
    if (!actions.includes(name)) throw invalid(`Unknown action "${name}". Use ${actions.join(", ")}.`);
    const shape = shapeOf(name, fields, viewport);
    if (mode === "ios" && !safari.has(name))
        throw invalid(`iOS mode runs frame, tap, text, key, button, scroll, wait, screenshot and show, so ${name} needs --mode emulate. Benchmarks and throttling need Device emulation.`);
    if (mode === "emulate" && name === "show") throw invalid("show opens Apple Simulator. Use --mode ios.");
    return { name, fields: shape };
}

function configure(options) {
    if (options.rest.length !== 1) throw invalid("Give one http or https URL. Run --help for options.");
    let target;
    try {
        target = new URL(options.rest[0]);
    } catch {
        throw invalid(`Not a URL: ${options.rest[0]}`);
    }
    if (!["http:", "https:"].includes(target.protocol)) throw invalid("Use an http or https URL.");
    if (target.username || target.password) throw invalid("Remove credentials from the URL.");
    if (!["emulate", "ios"].includes(options.mode))
        throw invalid(`Unknown mode "${options.mode}". Use emulate or ios.`);
    if (options.mode === "ios" && options.downloadBrowser)
        throw invalid("--download-browser applies only to emulation; iOS needs no Chromium.");
    if (!profiles[options.device])
        throw invalid(`Unknown device "${options.device}". Use mini, se, pro or pixel.`);
    const cpu = Number(options.cpu);
    if (![1, 4, 6].includes(cpu)) throw invalid(`CPU must be 1, 4 or 6, not "${options.cpu}".`);
    if (!["native", "4g"].includes(options.network))
        throw invalid(`Network must be native or 4g, not "${options.network}".`);
    if (options.mode !== "ios" && options.simulator)
        throw invalid("--simulator requires --mode ios.");
    if (options.mode === "ios" && options.device !== "mini")
        throw invalid("--device applies to emulation. Use --simulator <udid> to choose an Apple Simulator.");
    if (options.mode === "ios" && (cpu !== 1 || options.network !== "native" || options.landscape))
        throw invalid("iOS mode uses full speed and the device's current orientation. Use --mode emulate for throttling or rotation.");
    if (options.simulator && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(options.simulator))
        throw invalid(`Invalid Simulator UDID "${options.simulator}".`);
    const [width, height] = profiles[options.device];
    const viewport = options.landscape ? [height, width] : [width, height];
    return {
        url: target.href, mode: options.mode, device: options.device, simulator: options.simulator || undefined, cpu,
        network: options.network, landscape: options.landscape, downloadBrowser: options.downloadBrowser,
        capture: options.capture, actions: options.actions.map(value => action(value, viewport, options.mode)),
    };
}

function launch() {
    const child = spawn(nodeBin, [join(here, "server.js"), "--managed"], {
        cwd: here, stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || "0" },
    });
    child.stdin.on("error", () => {});
    let errors = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => {
        errors = (errors + chunk).slice(-2048);
    });
    let timer;
    const ready = new Promise((done, reject) => {
        let text = "";
        let settled = false;
        const settle = (error, origin) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (error) reject(error);
            else done(origin);
        };
        timer = setTimeout(() => settle(Error("Device Lab did not start within 60 seconds.")), 60000);
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", chunk => {
            text = (text + chunk).slice(-4096);
            const match = /Device Lab: (http:\/\/127\.0\.0\.1:\d+)\//.exec(text);
            if (match) settle(null, new URL(match[1]).origin);
        });
        child.once("error", error => settle(Error(`Could not start Device Lab: ${error.message}`)));
        child.once("exit", (code, signal) => {
            const detail = errors.trim().split("\n").pop();
            settle(Error(`Device Lab failed to start (${signal ?? code})${detail ? `: ${detail}` : "."}`));
        });
    });
    return { child, ready };
}

async function stop(child) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.stdin.end();
    // Cancellation is followed by device inspection and a Simulator shutdown of up to 60 seconds.
    const watchdog = setTimeout(() => child.kill("SIGKILL"), 120000);
    try {
        await exited;
    } finally {
        clearTimeout(watchdog);
    }
}

async function call(origin, body) {
    const timeout = body.action === "run" && body.mode === "ios" ? 300000
        : body.action === "benchmark" ? 120000 : 45000;
    let response;
    let result;
    try {
        response = await fetch(`${origin}/api`, {
            method: "POST",
            headers: { origin, "content-type": "application/json" },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeout),
        });
        result = await response.json();
    } catch (error) {
        if (["AbortError", "TimeoutError"].includes(error.name))
            throw Error(`Device Lab ${body.action} timed out after ${timeout / 1000} seconds.`);
        throw error;
    }
    if (!response.ok) throw Error(result.error || `Device Lab answered ${response.status}.`);
    return result;
}

async function ensureBrowser(origin, approved) {
    const status = await call(origin, { action: "browserStatus" });
    if (status.installed === true) return;
    if (!approved)
        throw Error("Chromium is not installed for Device emulation. Rerun with --download-browser only after explicit approval of the large Playwright Chromium download.");
    let job = await call(origin, { action: "installBrowser", download: true });
    try {
        while (job.state === "running") {
            await pause(250);
            job = await call(origin, { action: "browserInstall", id: job.id });
        }
    } catch (error) {
        if (job.state === "running")
            await call(origin, { action: "cancelBrowserInstall", id: job.id }).catch(() => {});
        throw error;
    }
    if (job.state === "error") throw Error(job.error || "Chromium installation failed.");
    if (job.state !== "ready") throw Error(`Chromium installation returned unexpected state "${job.state}".`);
    if (job.browser?.installed !== true)
        throw Error("Chromium installation completed but the companion did not report an installed browser.");
}

const strip = ({ image, ...rest }) => rest;

async function settle(origin, id) {
    let previous;
    for (let attempt = 0; attempt < 30; attempt++) {
        let current;
        try {
            current = strip(await call(origin, { action: "frame", id, image: false }));
        } catch (error) {
            if (!/context was destroyed|navigation|navigating|capture screenshot/i.test(error.message)) throw error;
            previous = undefined;
            await pause(100);
            continue;
        }
        if (previous && current.url === previous.url && current.generation === previous.generation) return;
        previous = current;
        await pause(100);
    }
    throw Error("Page did not settle after 30 frame checks.");
}

async function perform(origin, id, item, mode) {
    if (item.name === "wait") {
        await pause(item.fields.ms);
        return { action: "wait", ms: item.fields.ms };
    }
    if (mode === "emulate" && ["benchmark", "screenshot"].includes(item.name)) await settle(origin, id);
    const result = strip(await call(origin, {
        action: item.name, id, ...item.fields, ...(item.name === "frame" ? { image: false } : {}),
    }));
    if (mode === "emulate" && navigating.has(item.name)) await settle(origin, id);
    if (item.name === "screenshot")
        return { action: "screenshot", ...result, path: join(downloads, result.name) };
    return { action: item.name, ...item.fields, ...result };
}

async function main(argv) {
    const options = parse(argv);
    if (options.help) {
        await new Promise(done => process.stdout.write(`${usage}\n`, done));
        return 0;
    }
    const plan = configure(options);
    const { child, ready } = launch();
    companion = child;
    try {
        const origin = await ready;
        if (plan.mode === "emulate") await ensureBrowser(origin, plan.downloadBrowser);
        const run = await call(origin, {
            action: "run", panel: randomUUID(), mode: plan.mode, device: plan.device, simulator: plan.simulator,
            cpu: plan.cpu, network: plan.network, landscape: plan.landscape, url: plan.url,
        });
        const results = [];
        for (const item of plan.actions) results.push(await perform(origin, run.id, item, plan.mode));
        if (plan.mode === "emulate") await settle(origin, run.id);
        const final = await call(origin, { action: "frame", id: run.id, image: !!plan.capture });
        const output = {
            ok: true, mode: run.mode ?? plan.mode, width: final.width ?? run.width, height: final.height ?? run.height,
            device: final.device ?? run.device, results, frame: strip(final),
        };
        if (plan.capture) {
            const file = resolve(plan.capture);
            await writeFile(file, Buffer.from(final.image, "base64"), { mode: 0o600 });
            await chmod(file, 0o600);
            output.capture = file;
        }
        await stop(child);
        await new Promise(done => process.stdout.write(`${JSON.stringify(output)}\n`, done));
        return 0;
    } finally {
        await stop(child);
        if (plan?.mode === "ios") await shutdownSimulator().catch(() => {});
    }
}

try {
    process.exitCode = await main(process.argv.slice(2));
} catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = error.usage ? 2 : 1;
}
