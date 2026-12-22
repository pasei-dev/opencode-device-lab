import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { chromium, devices } from "playwright";
import { observe } from "./observe.js";
import { cancelSafari } from "./ios.js";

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
async function createPage({ device, landscape, cpu, network, url }) {
    const profile = profiles.get(device);
    if (!profile || ![1, 4, 6].includes(cpu) || !["native", "4g"].includes(network))
        throw Error("Invalid device or throttling settings.");
    const target = new URL(url);
    if (!["http:", "https:"].includes(target.protocol) || target.username || target.password)
        throw Error("Use an HTTP or HTTPS address without credentials.");
    const { width, height } = profile.screen;
    const viewport = landscape ? { width: height, height: width } : { width, height };
    const context = await browser.newContext({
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
    if (mode === "ios" && (device !== "mini" || cpu !== 1 || network !== "native" || landscape))
        throw Error("Apple Simulator uses iPhone 13 mini at full speed. Choose Device emulation for other settings.");
    const previous = previews.get(panel);
    if (previous?.benchmarking) throw Error("Benchmark in progress.");
    if (previous) {
        previews.delete(panel);
        await previous.context.close();
    }
    const config = { mode, device, url, cpu, network, landscape: !!landscape };
    const id = randomUUID();
    let preview;
    if (mode === "ios") {
        const { openSafari } = await import("./ios.js");
        if (stopping) throw Error("Device Lab is shutting down.");
        const safari = await openSafari(url);
        preview = { safari, context: safari, viewport: { width: 375, height: 812 } };
    } else {
        if (stopping) throw Error("Device Lab is shutting down.");
        preview = await createPage(config);
    }
    if (stopping) {
        await preview.context.close();
        throw Error("Simulator closed.");
    }
    const active = { id, ...preview, config, generation: 0, lastSeen: Date.now() };
    preview.page?.on("framenavigated", frame => {
        if (frame === preview.page.mainFrame()) active.generation++;
    });
    previews.set(panel, active);
    return { id, ...preview.viewport, mode: config.mode };
}

async function handle(input) {
    if (stopping) throw Error("Device Lab is shutting down.");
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
        const png = safari ? await safari.frame() : await page.screenshot({ type: "png" });
        const name = `Device Lab ${active.config.mode === "ios" ? "ios-simulator" : active.config.device} ${Date.now()}.png`;
        await writeFile(join(downloads, name), png, { flag: "wx", mode: 0o600 });
        return { name };
    }
    if (safari) {
        if (input.action === "show") {
            await safari.show();
            return {};
        }
        if (input.action !== "frame")
            throw Error("Use Apple Simulator for Safari input. Benchmarks and throttling require Device emulation.");
        const image = input.image === false ? null : await safari.frame();
        return {
            ...(image ? { image: image.toString("base64") } : {}), safari: true,
            url: active.config.url, generation: active.generation, mode: "ios",
        };
    }
    switch (input.action) {
        case "frame": {
            for (let attempt = 0; ; attempt++) {
                try {
                    return { ...await capture(page, session, input.image !== false), generation: active.generation };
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

async function capture(page, session, includeImage = true) {
    const image = includeImage
        ? await page.screenshot({ type: "jpeg", quality: 85, scale: "css", timeout: 5000 })
        : null;
    const metrics = await page.evaluate(() => window.deviceLabMetrics?.());
    const { currentIndex, entries } = await session.send("Page.getNavigationHistory");
    return {
        ...metrics, url: page.url(), back: currentIndex > 0 && entries[currentIndex - 1].url !== "about:blank",
        forward: currentIndex < entries.length - 1, ...(image ? { image: image.toString("base64") } : {}),
    };
}

const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
        if (req.headers.host !== host) return res.writeHead(403).end();
        const asset = assets.get(req.url);
        if (req.method === "GET" && asset) {
            res.setHeader("Content-Type", asset[1] + "; charset=utf-8");
            return res.end(await readFile(new URL(asset[0], import.meta.url)));
        }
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
        res.end(JSON.stringify({ error: error.message.split("\n")[0] }));
    }
});

const browser = await chromium.launch({ chromiumSandbox: true });
browser.on("disconnected", stop);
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
    process.stdin.destroy();
    if (server.listening) {
        server.close();
        server.closeAllConnections();
    }
    await Promise.allSettled([...previews.values()].map(item => item.context.close()));
    if (browser.isConnected()) await browser.close();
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
