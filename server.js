import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { chromium, devices } from "playwright";
import { observe } from "./observe.js";
import { cancelSafari } from "./ios.js";
import { describeEmulation, describeSimulator } from "./devices.js";
import { imageDimensions, pngDimensions } from "./png.js";
import { selectSimulator, simulatorInventory } from "./simulator.js";
import { cancelSimulatorInstall, simulatorInstall, startSimulatorInstall, stopSimulatorInstalls } from "./jobs.js";
import { chromeAsset, chromeManifest } from "./chrome.js";
import {
    browserInstall,
    browserStatus,
    cancelBrowserInstall,
    headlessShell,
    startBrowserInstall,
    stopBrowserInstalls,
} from "./browser.js";

const managed = process.argv.includes("--managed");
const port = managed ? 0 : 41739;
const results = process.env.DEVICE_LAB_RESULTS || fileURLToPath(new URL(".results/", import.meta.url));
const downloads = process.env.DEVICE_LAB_DOWNLOADS || join(homedir(), "Downloads");
let host;
const assets = new Map([
    ["/", ["index.html", "text/html"]],
    ["/client.js", ["client.js", "text/javascript"]],
    ["/style.css", ["style.css", "text/css"]],
]);
const profiles = new Map([
    ["mini", devices["iPhone 13 Mini"]],
    ["se", { ...devices["iPhone 13 Mini"], screen: { width: 375, height: 667 }, deviceScaleFactor: 2 }],
    ["pro", devices["iPhone 16 Pro"]],
    ["pixel", devices["Pixel 7"]],
]);

const previews = new Map();
const starting = new Set();
const runs = new Set();
let browser;
let browserStarting;

async function getBrowser() {
    if (browser?.isConnected()) return browser;
    if (!browserStarting) {
        browserStarting = chromium.launch({ chromiumSandbox: true, executablePath: headlessShell() }).then(instance => {
            browser = instance;
            instance.on("disconnected", stop);
            return instance;
        }).finally(() => {
            browserStarting = undefined;
        });
    }
    return browserStarting;
}

function missingBrowser() {
    const error = Error("Chromium setup is required for Device emulation. Choose Set up Chromium in Device Lab or rerun drive.js with --download-browser after explicit approval. Apple Simulator needs no Chromium download.");
    error.deviceLabCode = "browser-missing";
    return error;
}

async function createPage({ device, landscape, cpu, network, url }) {
    const profile = profiles.get(device);
    if (!profile || ![1, 4, 6].includes(cpu) || !["native", "4g"].includes(network))
        throw Error("Invalid device or throttling settings.");
    const target = new URL(url);
    if (!["http:", "https:"].includes(target.protocol) || target.username || target.password)
        throw Error("Use an HTTP or HTTPS address without credentials.");
    if (!(await browserStatus()).installed) throw missingBrowser();
    const instance = await getBrowser();
    const { width, height } = profile.screen;
    const viewport = landscape ? { width: height, height: width } : { width, height };
    const context = await instance.newContext({
        ...profile, viewport, screen: viewport, acceptDownloads: false,
    });
    try {
        const page = await context.newPage();
        context.on("page", popup => popup.close().catch(() => {}));
        await page.addInitScript(observe);
        const session = await context.newCDPSession(page);
        await session.send("Emulation.setCPUThrottlingRate", { rate: cpu });
        if (network === "4g") {
            await session.send("Network.enable");
            await session.send("Network.emulateNetworkConditions", {
                offline: false, latency: 100, downloadThroughput: 500000, uploadThroughput: 125000,
            });
        }
        await page.goto(target.href, { waitUntil: "domcontentloaded" });
        return { context, page, session, viewport };
    } catch (error) {
        await context.close();
        throw error;
    }
}

async function run(input) {
    const { panel, url, cpu, network, landscape } = input;
    // Accept the original device value while moving new callers to an explicit mode.
    const mode = input.mode ?? (input.device === "ios" ? "ios" : "emulate");
    const device = input.device === "ios" ? "mini" : input.device;
    if (!["emulate", "ios"].includes(mode)) throw Error("Invalid preview mode.");
    if (mode === "ios" && (cpu !== 1 || network !== "native" || landscape))
        throw Error("Apple Simulator uses full speed and the device's current orientation. Choose Device emulation for throttling or rotation.");
    if (input.simulator !== undefined && typeof input.simulator !== "string")
        throw Error("Invalid Simulator UDID.");
    const simulator = input.simulator || undefined;
    const previous = previews.get(panel);
    if (previous?.benchmarking) throw Error("Benchmark in progress.");
    if (previous) {
        previews.delete(panel);
        await previous.context.close();
    }
    const config = { mode, device, url, cpu, network, landscape: !!landscape, simulator };
    const id = randomUUID();
    let preview;
    if (mode === "ios") {
        const { openSafari } = await import("./ios.js");
        if (stopping) throw Error("Device Lab is shutting down.");
        const safari = await openSafari(url, { udid: simulator });
        preview = { safari, context: safari, viewport: { width: safari.width, height: safari.height } };
    } else {
        if (stopping) throw Error("Device Lab is shutting down.");
        preview = await createPage(config);
    }
    if (stopping) {
        await preview.context.close();
        throw Error("Simulator closed.");
    }
    const active = { id, ...preview, config, generation: 0, lastSeen: Date.now() };
    active.device = mode === "ios"
        ? describeSimulator({
            deviceType: preview.safari.device?.deviceTypeIdentifier ?? "",
            name: preview.safari.device?.name?.replace(/^Device Lab — /, "") ?? "",
            runtime: preview.safari.device?.runtimeName ?? "",
            width: preview.viewport.width, height: preview.viewport.height,
        })
        : describeEmulation(device, { landscape: !!landscape });
    preview.page?.on("framenavigated", frame => {
        if (frame === preview.page.mainFrame()) active.generation++;
    });
    previews.set(panel, active);
    return { id, ...preview.viewport, mode: config.mode, device: active.device };
}

// Reading Xcode's chrome means plists plus a rasterize per artwork, which is
// too slow to repeat on every side-button press. Xcode's chrome cannot change
// while the server runs, so the first answer is the answer.
const chromeManifests = new Map();
function chromeFor(deviceType) {
    if (!chromeManifests.has(deviceType)) {
        const pending = chromeManifest(deviceType);
        chromeManifests.set(deviceType, pending);
        pending.catch(() => chromeManifests.delete(deviceType));
    }
    return chromeManifests.get(deviceType);
}

async function handle(input) {
    if (stopping) throw Error("Device Lab is shutting down.");
    if (input.action === "browserStatus") return browserStatus();
    if (input.action === "installBrowser") {
        if (input.download !== true) throw Error("Explicit Chromium download approval is required.");
        return startBrowserInstall({ download: true });
    }
    if (input.action === "browserInstall") return browserInstall(input.id);
    if (input.action === "cancelBrowserInstall") return cancelBrowserInstall(input.id);
    if (input.action === "simulators") return simulatorInventory();
    if (input.action === "chrome") {
        if (typeof input.deviceType !== "string" || !input.deviceType.trim() || input.deviceType.length > 200)
            throw Error("Invalid Simulator device type.");
        return { chrome: await chromeFor(input.deviceType) };
    }
    if (input.action === "installSimulator") {
        if (typeof input.deviceType !== "string") throw Error("Choose a Simulator model.");
        if (input.download !== undefined && typeof input.download !== "boolean")
            throw Error("Simulator download approval must be a boolean.");
        return startSimulatorInstall({ deviceType: input.deviceType, download: input.download ?? false });
    }
    if (input.action === "simulatorInstall") return simulatorInstall(input.id);
    if (input.action === "cancelSimulatorInstall") return cancelSimulatorInstall(input.id);
    if (input.action === "selectSimulator") return selectSimulator({ udid: input.udid });
    if (input.action === "run") {
        const { panel } = input;
        if (typeof panel !== "string" || !/^[a-f0-9-]{36}$/.test(panel)) throw Error("Invalid panel.");
        if (starting.has(panel)) throw Error("Another run is starting.");
        if (!previews.has(panel) && previews.size + starting.size >= 8)
            throw Error("Too many previews. Close unused panels and retry in two minutes.");
        starting.add(panel);
        const operation = run(input);
        runs.add(operation);
        try {
            return await operation;
        } finally {
            starting.delete(panel);
            runs.delete(operation);
        }
    }
    const active = [...previews.values()].find(item => item.id === input.id);
    if (!active) throw Error("Preview expired. Run again.");
    const { page, session, safari } = active;
    active.lastSeen = Date.now();
    if (input.action === "screenshot") {
        const png = safari ? await safari.screenshot() : await page.screenshot({ type: "png" });
        const base = `Device Lab ${active.config.mode === "ios" ? "ios-simulator" : active.config.device} ${Date.now()}.png`;
        const name = await saveScreenshot(base, png);
        return {
            name, image: png.toString("base64"), ...pngDimensions(png),
            url: active.config.url, generation: active.generation, mode: active.config.mode,
            device: active.device,
        };
    }
    if (safari) {
        if (input.action === "show") {
            await safari.show();
            return {};
        }
        if (input.action === "tap") {
            const { x, y } = input;
            if (!Number.isFinite(x) || !Number.isFinite(y)) throw Error("Tap coordinates must be numbers.");
            if (x < 0 || y < 0 || x > active.viewport.width || y > active.viewport.height)
                throw Error("Tap coordinates are outside the Simulator screen.");
            await safari.tap({ x, y });
            return { input: "tap", x, y };
        }
        if (input.action === "scroll") {
            const dy = Number(input.dy);
            if (!Number.isFinite(dy) || dy === 0) throw Error("Scroll distance must be a number.");
            const distance = Math.max(-600, Math.min(600, dy * 2));
            const middle = active.viewport.width / 2;
            const centre = active.viewport.height / 2;
            await safari.drag({
                from: { x: middle, y: centre + distance / 2 },
                to: { x: middle, y: centre - distance / 2 },
            });
            return { input: "scroll", dy };
        }
        if (input.action === "text") {
            if (typeof input.text !== "string" || !input.text.length || input.text.length > 120)
                throw Error("Type between 1 and 120 characters.");
            await safari.text({ text: input.text });
            return { input: "text", length: input.text.length };
        }
        if (input.action === "key") {
            if (typeof input.key !== "string") throw Error("Choose a key.");
            await safari.key({ key: input.key });
            return { input: "key", key: input.key };
        }
        if (input.action === "button") {
            if (typeof input.name !== "string" || !input.name) throw Error("Choose a hardware button.");
            const manifest = await chromeFor(active.device?.deviceType ?? "");
            const button = manifest?.buttons?.find(candidate => candidate.name === input.name);
            if (!button || button.usage === null || button.usagePage === null)
                throw Error("That button is not available on this Simulator.");
            await safari.button({ page: button.usagePage, usage: button.usage, type: button.type });
            return { input: "button", name: input.name };
        }
        if (input.action !== "frame")
            throw Error("Use Device emulation for navigation, benchmarks and throttling. The Simulator accepts taps, typing, keys, scrolling and its side buttons.");
        const image = input.image === false ? null : await safari.frame();
        let imageSize;
        if (image) {
            // Streamed frames are scaled down for the pane; the descriptor keeps
            // the Simulator's native pixel size, so report both sizes.
            imageSize = imageDimensions(image);
            if (!safari.frames?.()) active.viewport = imageSize;
            active.device = describeSimulator({
                deviceType: safari.device?.deviceTypeIdentifier ?? "",
                name: safari.device?.name?.replace(/^Device Lab — /, "") ?? "",
                runtime: safari.device?.runtimeName ?? "",
                width: active.viewport.width, height: active.viewport.height,
            });
        }
        return {
            ...(image ? {
                image: image.toString("base64"), imageType: "jpeg",
                imageWidth: imageSize.width, imageHeight: imageSize.height,
            } : {}), safari: true,
            width: active.viewport.width, height: active.viewport.height,
            url: active.config.url, generation: active.generation, mode: "ios",
            device: active.device,
        };
    }
    switch (input.action) {
        case "button":
            throw Error("Hardware side buttons exist only in iOS Simulator mode.");
        case "frame": {
            for (let attempt = 0; ; attempt++) {
                try {
                    return {
                        ...await capture(page, session, input.image !== false),
                        device: active.device, generation: active.generation,
                    };
                } catch (error) {
                    if (attempt >= 2 || !/context was destroyed|navigation|navigating|capture screenshot/i.test(error.message)) throw error;
                    await page.waitForLoadState("domcontentloaded");
                    await page.waitForTimeout(50 * (attempt + 1));
                }
            }
        }
        case "benchmark": {
            if (active.benchmarking) throw Error("Benchmark in progress.");
            active.benchmarking = true;
            try {
                const { benchmark } = await import("./benchmark.js");
                const generation = active.generation;
                function validate() {
                    if (stopping || active.generation !== generation || page.isClosed())
                        throw Error("Page changed during the benchmark.");
                }
                const comparison = await benchmark({ ...active.config, url: page.url() }, createPage, results, validate);
                return { ...comparison, generation };
            } finally {
                active.benchmarking = false;
            }
        }
        case "back":
        case "forward":
            await page[input.action === "back" ? "goBack" : "goForward"]({ waitUntil: "domcontentloaded" });
            return {};
        case "reload":
            await page.reload({ waitUntil: "domcontentloaded" });
            return {};
        case "key":
            if (typeof input.key !== "string" || input.key.length > 32) throw Error("Invalid key.");
            await page.keyboard.press(input.key);
            if (input.key === "Enter") await page.waitForLoadState("domcontentloaded");
            return {};
        case "text":
            if (typeof input.text !== "string") throw Error("Invalid text.");
            await page.keyboard.insertText(input.text);
            return {};
        case "tap":
            await page.touchscreen.tap(input.x, input.y);
            return {};
        case "scroll":
            await page.mouse.wheel(0, input.dy);
            return {};
        default:
            throw Error("Unknown preview action.");
    }
}

async function saveScreenshot(base, png) {
    for (let attempt = 0; attempt < 20; attempt++) {
        const name = attempt ? base.replace(/\.png$/, ` ${attempt + 1}.png`) : base;
        try {
            await writeFile(join(downloads, name), png, { flag: "wx", mode: 0o600 });
            return name;
        } catch (error) {
            if (error.code !== "EEXIST") throw error;
        }
    }
    throw Error("Could not save the screenshot in Downloads.");
}

async function capture(page, session, includeImage = true) {    const image = includeImage
        ? await page.screenshot({ type: "jpeg", quality: 85, scale: "css", timeout: 5000 })
        : null;
    const metrics = await page.evaluate(() => window.deviceLabMetrics?.());
    const { currentIndex, entries } = await session.send("Page.getNavigationHistory");
    return {
        ...metrics, url: page.url(), back: currentIndex > 0 && entries[currentIndex - 1].url !== "about:blank",
        forward: currentIndex < entries.length - 1, ...(image ? { image: image.toString("base64") } : {}),
    };
}

const chromeAssets = new Map();
const chromePNGs = new Map();

async function findChromeAsset(bundle, name) {
    const key = `${bundle}/${name}`;
    const cached = chromeAssets.get(key);
    if (cached) return cached;
    const operation = chromeAsset(bundle, name);
    chromeAssets.set(key, operation);
    try {
        const asset = await operation;
        if (!asset) chromeAssets.delete(key);
        return asset;
    } catch (error) {
        chromeAssets.delete(key);
        throw error;
    }
}

async function renderChrome(asset, key, width) {
    const cached = chromePNGs.get(key);
    if (cached) return cached;
    const operation = Promise.resolve().then(() => asset.rasterize(width));
    chromePNGs.set(key, operation);
    try {
        const png = await operation;
        chromePNGs.set(key, png);
        return png;
    } catch (error) {
        chromePNGs.delete(key);
        throw error;
    }
}

async function serveChrome(req, res) {
    let url;
    try {
        url = new URL(req.url, `http://${host}`);
    } catch {
        return res.writeHead(404).end();
    }
    const match = /^\/chrome\/([^/]+)\/([^/]+)\.png$/.exec(url.pathname);
    if (!match) return res.writeHead(404).end();
    let bundle;
    let name;
    try {
        bundle = decodeURIComponent(match[1]);
        name = decodeURIComponent(match[2]);
    } catch {
        return res.writeHead(404).end();
    }
    let asset;
    try {
        asset = await findChromeAsset(bundle, name);
    } catch {
        return res.writeHead(404).end();
    }
    if (!asset) return res.writeHead(404).end();
    const parameter = url.searchParams.get("w");
    const requested = parameter === null || !parameter.trim() ? NaN : Number(parameter);
    const width = Math.max(16, Math.min(4096, Math.round(
        Number.isFinite(requested) ? requested : asset.manifest.artwork * 3,
    )));
    let png;
    try {
        png = await renderChrome(asset, `${bundle}/${name}/${width}`, width);
    } catch {
        return res.writeHead(404).end();
    }
    res.writeHead(200, {
        "Content-Type": "image/png",
        "Cache-Control": "public, max-age=86400",
    });
    return res.end(png);
}

// The Simulator display streams as one multipart response so the pane can
// render every change without a request per frame.
function streamFrames(req, res) {
    const id = new URL(req.url, `http://${host}`).searchParams.get("id");
    const active = [...previews.values()].find(item => item.id === id);
    const stream = active?.safari?.frames?.();
    if (!stream) return res.writeHead(404).end();
    active.lastSeen = Date.now();
    res.writeHead(200, {
        "Content-Type": "multipart/x-mixed-replace; boundary=frame",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
    });
    const send = frame => {
        if (res.writableEnded) return;
        active.lastSeen = Date.now();
        res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.image.length}\r\n\r\n`);
        res.write(frame.image);
        res.write("\r\n");
    };
    const unsubscribe = stream.subscribe(send);
    const current = stream.latest();
    if (current) send(current);
    const finish = () => {
        unsubscribe();
        if (!res.writableEnded) res.end();
    };
    req.on("close", finish);
    res.on("close", finish);
}

const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
        if (req.headers.host !== host) return res.writeHead(403).end();
        const asset = assets.get(req.url);
        if (req.method === "GET" && asset) {
            res.setHeader("Content-Type", asset[1] + "; charset=utf-8");
            return res.end(await readFile(new URL(asset[0], import.meta.url)));
        }
        if (req.method === "GET" && req.url.startsWith("/ios-frames?"))
            return streamFrames(req, res);
        if (req.method === "GET" && req.url.startsWith("/chrome/"))
            return serveChrome(req, res);
        if (req.method !== "POST" || req.url !== "/api" || req.headers.origin !== `http://${host}`
            || req.headers["content-type"]?.split(";")[0] !== "application/json")
            return res.writeHead(403).end();
        let body = "";
        req.setEncoding("utf8");
        for await (const chunk of req) {
            body += chunk;
            if (body.length > 16384) return res.writeHead(413).end();
        }
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(await handle(JSON.parse(body))));
    } catch (error) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
            error: error.message.split("\n")[0],
            ...(error.deviceLabCode ? { code: error.deviceLabCode } : {}),
        }));
    }
});

setInterval(() => {
    for (const [panel, active] of previews) {
        if (active.benchmarking || starting.has(panel) || Date.now() - active.lastSeen <= 120000) continue;
        active.context.close().catch(() => {});
        previews.delete(panel);
    }
}, 30000).unref();
let stopping = false;
async function stop() {
    if (stopping) return;
    stopping = true;
    cancelSafari();
    const installsStopped = Promise.all([stopSimulatorInstalls(), stopBrowserInstalls()]);
    process.stdin.destroy();
    if (server.listening) {
        server.close();
        server.closeAllConnections();
    }
    await Promise.allSettled([...previews.values()].map(item => item.context.close()));
    await browserStarting?.catch(() => {});
    if (browser?.isConnected()) await browser.close();
    browser = undefined;
    await installsStopped;
    await Promise.allSettled([...runs]);
}
server.on("error", error => {
    const detail = error.code === "EADDRINUSE" && !managed
        ? `port ${port} is already in use; stop the other server or use --managed.`
        : error.message;
    console.error(`Device Lab: ${detail}`);
    stop().catch(() => {}).finally(() => { process.exitCode = 1; });
});
if (managed) {
    process.stdin.once("end", stop);
    process.stdin.resume();
    process.once("SIGTERM", stop);
}
server.listen(port, "127.0.0.1", () => {
    host = `127.0.0.1:${server.address().port}`;
    console.log(`Device Lab: http://${host}/`);
});
