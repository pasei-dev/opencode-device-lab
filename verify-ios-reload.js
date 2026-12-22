import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { leaseSimulator, openSafari } from "./ios.js";

const exec = promisify(execFile);
const here = fileURLToPath(new URL(".", import.meta.url));
const idFile = process.env.DEVICE_LAB_SIMULATOR_ID_FILE || new URL(".simulator-id", import.meta.url);
const maximum = 32 * 1024 * 1024;
const name = "Device Lab — iPhone 13 mini";
const type = "com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini";
let udid;
let bootedByScript = false;
let generation = 0;

function run(file, args, { timeout, label }) {
    return new Promise((resolve, reject) => {
        execFile(file, args, { timeout, maxBuffer: maximum, encoding: "utf8" }, (error, stdout, stderr) => {
            if (!error) return resolve(stdout);
            const detail = String(stderr).trim().split("\n")[0] || error.message;
            const reason = error.killed ? `${label} timed out after ${timeout} ms.` : `${label} failed: ${detail}`;
            reject(Error(reason));
        });
    });
}

const simctl = (args, options) => run("/usr/bin/xcrun", ["simctl", ...args], {
    ...options,
    label: `simctl ${args[0]}`,
});

async function listing() {
    const output = await simctl(["list", "devices", "available", "--json"], { timeout: 20000 });
    return Object.values(JSON.parse(output).devices).flat();
}

async function prepareDevice() {
    const configured = (await readFile(idFile, "utf8")).trim();
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(configured))
        throw Error("Invalid UDID in the simulator ID file.");
    udid = configured;
    const findDevice = devices => devices.find(item => item.udid === udid.toUpperCase());
    const device = findDevice(await listing());
    if (!device) throw Error("The configured Simulator is not installed or available.");
    if (device.name !== name || device.deviceTypeIdentifier !== type)
        throw Error(`The configured Simulator is not "${name}".`);
    if (device.state === "Booted") return;
    try {
        await simctl(["boot", udid], { timeout: 60000 });
        bootedByScript = true;
    } catch (error) {
        const current = findDevice(await listing());
        if (current?.state !== "Booted") throw error;
        bootedByScript = true;
    }
    await simctl(["bootstatus", udid, "-b"], { timeout: 180000 });
}

async function assertCenter(image, expected, label) {
    const directory = await mkdtemp(join(tmpdir(), "device-lab-verify-ios-reload-"));
    try {
        const png = join(directory, "frame.png");
        const bmp = join(directory, "frame.bmp");
        await writeFile(png, image);
        await exec("/usr/bin/sips", ["-s", "format", "bmp", png, "--out", bmp]);
        const bitmap = await readFile(bmp);
        assert.equal(bitmap.toString("ascii", 0, 2), "BM");
        assert.equal(bitmap.readUInt16LE(28), 32);
        const offset = bitmap.readUInt32LE(10);
        const width = bitmap.readInt32LE(18);
        const height = Math.abs(bitmap.readInt32LE(22));
        const pixel = offset + (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
        assert.deepEqual([...bitmap.subarray(pixel, pixel + 3)], expected, `Safari did not render the ${label} background.`);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

async function closePage(page) {
    if (!page.listening) return;
    const closed = new Promise(done => page.close(done));
    page.closeAllConnections();
    await closed;
}

async function assertExclusive(url) {
    const module = new URL("ios.js", import.meta.url).href;
    const source = `import { openSafari } from ${JSON.stringify(module)}; await openSafari(${JSON.stringify(url)});`;
    let failure;
    try {
        await exec(process.execPath, ["--input-type=module", "--eval", source], { cwd: here, timeout: 10000 });
    } catch (error) {
        failure = error;
    }
    assert.ok(failure, "Another process acquired the Simulator during the reload verifier's lease.");
    assert.match(String(failure.stderr), /Simulator is already in use \(port 41740\)/);
}

async function main() {
    let release;
    let safari;
    let failure;
    let success;
    let redirected = false;
    let markOtherRequested;
    const otherRequested = new Promise(resolve => { markOtherRequested = resolve; });
    const page = createServer((request, response) => {
        response.setHeader("Cache-Control", "no-store");
        const path = new URL(request.url, "http://127.0.0.1").pathname;
        if (path === "/favicon.ico") {
            response.writeHead(204);
            response.end();
            return;
        }
        if (path === "/other") {
            response.setHeader("Content-Type", "text/html; charset=utf-8");
            response.end(`
                <meta name="viewport" content="width=device-width">
                <style>html,body{margin:0;min-height:100%;background:white}</style>
                <script src="/other.js"></script>
            `);
            return;
        }
        if (path === "/other.js") {
            markOtherRequested();
            response.setHeader("Content-Type", "text/javascript; charset=utf-8");
            const timer = setTimeout(() => response.end(`
                window.addEventListener("load", () => {
                    document.documentElement.style.background = "#00ff00";
                    document.body.style.background = "#00ff00";
                });
            `), 5000);
            timer.unref();
            response.on("close", () => clearTimeout(timer));
            return;
        }
        if (path === "/final") {
            response.writeHead(302, { Location: "/final/" });
            response.end();
            return;
        }
        if (path === "/final.js") {
            response.setHeader("Content-Type", "text/javascript; charset=utf-8");
            const timer = setTimeout(() => response.end(`
                window.addEventListener("load", () => {
                    document.documentElement.style.background = "#00ff00";
                    document.body.style.background = "#00ff00";
                });
            `), 1000);
            timer.unref();
            response.on("close", () => clearTimeout(timer));
            return;
        }
        if (path === "/final/") {
            redirected = true;
            response.setHeader("Content-Type", "text/html; charset=utf-8");
            response.end(`
                <meta name="viewport" content="width=device-width">
                <style>html,body{margin:0;min-height:100%;background:white}</style>
                <script src="/final.js"></script>
            `);
            return;
        }
        if (path === "/slow.js") {
            const scriptGeneration = generation;
            const color = scriptGeneration === 1 ? "#ff0000" : "#0000ff";
            response.setHeader("Content-Type", "text/javascript; charset=utf-8");
            const timer = setTimeout(() => response.end(`
                window.addEventListener("load", () => {
                    document.documentElement.style.background = "${color}";
                    document.body.style.background = "${color}";
                });
            `), scriptGeneration === 1 ? 1000 : 5000);
            timer.unref();
            response.on("close", () => clearTimeout(timer));
            return;
        }
        if (path === "/" && request.headers.accept?.toLowerCase().includes("text/html")) {
            generation += 1;
            response.setHeader("Content-Type", "text/html; charset=utf-8");
            response.end(`
                <meta name="viewport" content="width=device-width">
                <style>html,body{margin:0;min-height:100%;background:white}</style>
                <script src="/slow.js"></script>
            `);
            return;
        }
        response.writeHead(404);
        response.end();
    });
    try {
        release = await leaseSimulator();
        await prepareDevice();
        page.listen(0, "127.0.0.1");
        await once(page, "listening");
        const url = `http://127.0.0.1:${page.address().port}/`;

        let started = Date.now();
        safari = await openSafari(url);
        const firstElapsed = Date.now() - started;
        await assertCenter(await safari.frame(), [0, 0, 255], "first red");
        await safari.close();
        safari = undefined;
        await assertExclusive(url);

        await simctl(["openurl", udid, new URL("/other", url).href], { timeout: 30000 });
        let timer;
        try {
            await Promise.race([
                otherRequested,
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(Error("Safari did not request the unrelated tab fixture.")), 30000);
                }),
            ]);
        } finally {
            clearTimeout(timer);
        }

        started = Date.now();
        safari = await openSafari(url);
        const secondElapsed = Date.now() - started;
        await assertCenter(await safari.frame(), [255, 0, 0], "second blue");
        assert.ok(secondElapsed >= 4000, `Second same-URL open took ${secondElapsed} ms; expected at least 4000 ms.`);
        await safari.close();
        safari = undefined;

        started = Date.now();
        safari = await openSafari(new URL("/final", url).href);
        const redirectElapsed = Date.now() - started;
        await assertCenter(await safari.frame(), [0, 255, 0], "redirected green");
        assert.equal(redirected, true, "Safari did not follow the trailing-slash redirect.");
        assert.equal(generation, 2, `Expected exactly two HTML document generations, got ${generation}.`);
        success = `Same-URL Safari reload with a loading unrelated tab and redirect passed: first ${firstElapsed} ms, second ${secondElapsed} ms, redirect ${redirectElapsed} ms, generation ${generation}.`;
    } catch (error) {
        failure = error;
    } finally {
        if (safari) {
            try {
                await safari.close();
            } catch (error) {
                failure ??= error;
            }
        }
        try {
            await closePage(page);
        } catch (error) {
            failure ??= error;
        }
        if (bootedByScript) {
            try {
                const device = (await listing()).find(item => item.udid === udid.toUpperCase());
                if (device?.state === "Booted") await simctl(["shutdown", udid], { timeout: 60000 });
            } catch (error) {
                failure ??= error;
            }
        }
        try {
            await release?.();
        } catch (error) {
            failure ??= error;
        }
    }
    if (failure) throw failure;
    console.log(success);
}

try {
    await main();
} catch (error) {
    const message = String(error?.message ?? error);
    throw Error(udid ? message.replace(new RegExp(udid, "gi"), "<redacted>") : message);
}
