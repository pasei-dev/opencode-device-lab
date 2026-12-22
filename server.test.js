import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const panel = "123e4567-e89b-42d3-a456-426614174000";
const target = "http://example.test/";

async function within(promise, milliseconds, label) {
    let timer;
    const expired = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(`${label} timed out after ${milliseconds} ms.`)), milliseconds);
    });
    try {
        return await Promise.race([promise, expired]);
    } finally {
        clearTimeout(timer);
    }
}

function post(origin, input) {
    const body = JSON.stringify(input);
    return new Promise((resolve, reject) => {
        const req = request({
            hostname: origin.hostname,
            port: origin.port,
            path: "/api",
            method: "POST",
            agent: false,
            headers: {
                Host: origin.host,
                Origin: origin.origin,
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(body),
                Connection: "close",
            },
        }, response => {
            let text = "";
            response.setEncoding("utf8");
            response.on("data", chunk => {
                text += chunk;
            });
            response.on("end", () => {
                try {
                    resolve({ status: response.statusCode, body: JSON.parse(text) });
                } catch (error) {
                    reject(error);
                }
            });
            response.on("aborted", () => reject(Error("The HTTP response was aborted.")));
            response.on("error", reject);
        });
        req.on("error", reject);
        req.end(body);
    });
}

test("shutdown during Safari replacement does not open another preview", { timeout: 20000 }, async t => {
    const downloads = await mkdtemp(join(tmpdir(), "device-lab-server-"));
    t.after(() => rm(downloads, { recursive: true, force: true }));
    const child = spawn(process.execPath, [
        "--experimental-loader",
        join(here, "server.test-loader.js"),
        join(here, "server.test-child.js"),
        "--managed",
    ], {
        cwd: here,
        env: {
            ...process.env,
            PLAYWRIGHT_BROWSERS_PATH: "0",
            DEVICE_LAB_CHROMIUM_EXECUTABLE: join(here, "missing-test-chromium"),
            DEVICE_LAB_DOWNLOADS: downloads,
        },
        stdio: ["pipe", "pipe", "pipe", "ipc"],
    });
    let stdout = "";
    let stderr = "";
    let exitResult;
    const exited = new Promise(resolve => {
        child.once("error", error => resolve({ error }));
        child.once("exit", (code, signal) => resolve({ code, signal }));
    }).then(result => {
        exitResult = result;
        return result;
    });
    t.after(async () => {
        if (exitResult) return;
        child.kill("SIGKILL");
        await within(exited, 2000, "child cleanup");
    });

    const messages = [];
    const waiters = new Set();
    child.on("message", message => {
        messages.push(message);
        for (const waiter of [...waiters]) waiter(message);
    });
    function waitForMessage(type) {
        const existing = messages.find(message => message?.type === type);
        if (existing) return Promise.resolve(existing);
        return new Promise(resolve => {
            const waiter = message => {
                if (message?.type !== type) return;
                waiters.delete(waiter);
                resolve(message);
            };
            waiters.add(waiter);
        });
    }

    let readyResolve;
    let readyReject;
    const ready = new Promise((resolve, reject) => {
        readyResolve = resolve;
        readyReject = reject;
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => {
        stdout += chunk;
        const match = stdout.match(/Device Lab: (http:\/\/127\.0\.0\.1:\d+\/)/);
        if (match) readyResolve(new URL(match[1]));
    });
    child.stderr.on("data", chunk => {
        stderr = (stderr + chunk).slice(-8192);
    });
    child.once("error", readyReject);
    child.once("exit", (code, signal) => {
        readyReject(Error(`Child exited before listening (code ${code}, signal ${signal}). ${stderr}`));
    });

    const origin = await within(ready, 5000, "server startup");
    const input = {
        action: "run",
        panel,
        url: target,
        mode: "ios",
        device: "ios",
        simulator: "",
        cpu: 1,
        network: "native",
        landscape: false,
    };
    const browser = await within(post(origin, { action: "browserStatus" }), 5000, "browser status");
    assert.equal(browser.status, 200);
    assert.deepEqual(browser.body, { installed: false });
    const emulation = await within(post(origin, {
        action: "run", panel, url: target, mode: "emulate", device: "mini",
        cpu: 1, network: "native", landscape: false,
    }), 5000, "emulation without Chromium");
    assert.equal(emulation.status, 400);
    assert.equal(emulation.body.code, "browser-missing");
    assert.match(emulation.body.error, /Choose Set up Chromium/);

    const first = await within(post(origin, input), 5000, "first public run");
    assert.equal(first.status, 200);
    assert.equal(first.body.mode, "ios");
    assert.equal(first.body.width, 375);
    assert.equal(first.body.height, 812);
    assert.match(first.body.id, /^[a-f0-9-]{36}$/);
    const rotated = await within(post(origin, { action: "frame", id: first.body.id }), 5000, "rotated Safari frame");
    assert.equal(rotated.status, 200);
    assert.equal(rotated.body.width, 812);
    assert.equal(rotated.body.height, 375);
    const screenshot = await within(post(origin, { action: "screenshot", id: first.body.id }), 5000, "Safari screenshot");
    assert.equal(screenshot.status, 200);
    assert.match(screenshot.body.name, /^Device Lab ios-simulator \d+\.png$/);
    const saved = await readFile(join(downloads, screenshot.body.name));
    assert.equal((await stat(join(downloads, screenshot.body.name))).mode & 0o777, 0o600);
    assert.deepEqual(Buffer.from(screenshot.body.image, "base64"), saved);
    assert.deepEqual(screenshot.body, {
        name: screenshot.body.name, image: saved.toString("base64"), width: 812, height: 375,
        url: target, generation: 0, mode: "ios",
        device: {
            mode: "ios", name: "iPhone 13 mini",
            deviceType: "com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini", runtime: "iOS 27.3",
            width: 812, height: 375, pixelRatio: 3, coordinateSpace: "pixels", orientation: "landscape",
            points: { width: 271, height: 125 },
            notch: { kind: "notch", width: 486, height: 90, radius: 45, top: 0, side: "left" },
            safeArea: { top: 0, right: 150, bottom: 63, left: 150 },
        },
    });

    const replacement = post(origin, input).then(
        response => ({ response }),
        error => ({ error }),
    );
    await within(waitForMessage("close"), 5000, "replacement context close");
    const shutdown = (async () => {
        child.stdin.end();
        await waitForMessage("cancelSafari");
        child.send({ type: "release-close" });
        return exited;
    })();
    const result = await within(shutdown, 5000, "child shutdown");
    if (result.error) throw result.error;
    assert.equal(result.signal, null);
    assert.equal(result.code, 0);

    const second = await within(replacement, 1000, "replacement HTTP settlement");
    if (second.response) {
        assert.equal(second.response.status, 400);
        assert.deepEqual(second.response.body, { error: "Device Lab is shutting down." });
    } else {
        assert.ok(second.error instanceof Error, "Replacement returned neither an HTTP response nor an error.");
    }
    const opens = messages.filter(message => message?.type === "openSafari");
    assert.equal(opens.length, 1, "Replacement called openSafari again during shutdown.");
    assert.equal(opens[0].call, 1);
    assert.equal(opens[0].url, target);
    assert.equal(opens[0].udid, undefined);
    assert.equal(messages.filter(message => message?.type === "cancelSafari").length, 1);
    assert.equal(messages.filter(message => message?.type === "close").length, 1);
    assert.equal(messages.filter(message => message?.type === "launch").length, 0,
        "Missing Chromium or iOS mode must not launch Chromium.");
});

test("emulation screenshot returns the saved PNG bytes and metadata", { timeout: 60000 }, async t => {
    const downloads = await mkdtemp(join(tmpdir(), "device-lab-server-"));
    t.after(() => rm(downloads, { recursive: true, force: true }));
    const fixture = createServer((request, response) => {
        response.setHeader("Content-Type", "text/html");
        response.end("<!doctype html><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><style>body{margin:0}</style>");
    });
    fixture.listen(0, "127.0.0.1");
    await new Promise((resolve, reject) => {
        fixture.once("listening", resolve);
        fixture.once("error", reject);
    });
    t.after(() => {
        fixture.closeAllConnections();
        fixture.close();
    });
    const url = `http://127.0.0.1:${fixture.address().port}/`;
    const child = spawn(process.execPath, [join(here, "server.js"), "--managed"], {
        cwd: here,
        env: {
            ...process.env,
            PLAYWRIGHT_BROWSERS_PATH: "0",
            DEVICE_LAB_DOWNLOADS: downloads,
            DEVICE_LAB_SIMULATOR_ID_FILE: join(downloads, "missing-simulator-id"),
        },
        stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    let exitResult;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => {
        stderr = (stderr + chunk).slice(-8192);
    });
    const exited = new Promise(resolve => {
        child.once("error", error => resolve({ error }));
        child.once("exit", (code, signal) => resolve({ code, signal }));
    }).then(result => {
        exitResult = result;
        return result;
    });
    t.after(async () => {
        if (exitResult) return;
        child.stdin.end();
        const result = await within(exited, 5000, "emulation companion cleanup");
        if (result.error) throw result.error;
    });
    const origin = await within(new Promise((resolve, reject) => {
        let stdout = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", chunk => {
            stdout += chunk;
            const match = stdout.match(/Device Lab: (http:\/\/127\.0\.0\.1:\d+\/)/);
            if (match) resolve(new URL(match[1]));
        });
        child.once("error", reject);
        child.once("exit", (code, signal) => {
            reject(Error(`Child exited before listening (code ${code}, signal ${signal}). ${stderr}`));
        });
    }), 5000, "emulation server startup");

    const run = await within(post(origin, {
        action: "run", panel, url, mode: "emulate", device: "mini",
        cpu: 1, network: "native", landscape: false,
    }), 10000, "emulation run");
    assert.equal(run.status, 200, JSON.stringify(run.body));
    assert.equal(run.body.width, 375);
    assert.equal(run.body.height, 812);
    const screenshot = await within(post(origin, { action: "screenshot", id: run.body.id }), 10000, "emulation screenshot");
    assert.equal(screenshot.status, 200, JSON.stringify(screenshot.body));
    assert.match(screenshot.body.name, /^Device Lab mini \d+\.png$/);
    const path = join(downloads, screenshot.body.name);
    const saved = await readFile(path);
    assert.equal(saved.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(Buffer.from(screenshot.body.image, "base64"), saved);
    assert.deepEqual(screenshot.body, {
        name: screenshot.body.name, image: saved.toString("base64"),
        width: saved.readUInt32BE(16), height: saved.readUInt32BE(20),
        url, generation: 0, mode: "emulate",
        device: {
            mode: "emulate", id: "mini", name: "iPhone 13 mini",
            width: 375, height: 812, pixelRatio: 3, coordinateSpace: "css", orientation: "portrait",
            notch: { kind: "notch", width: 162, height: 30, radius: 15, top: 0, side: "top" },
            safeArea: { top: 50, bottom: 34, left: 0, right: 0 },
        },
    });
});
