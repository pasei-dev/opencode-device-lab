import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const idFile = process.env.DEVICE_LAB_SIMULATOR_ID_FILE || new URL(".simulator-id", import.meta.url);
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let checks = 0;
let companion;
let fixture;
let interrupted = false;

function interruption() {
    const error = Error("Interrupted.");
    error.exitCode = 130;
    return error;
}

async function check(name, operation) {
    if (interrupted) throw interruption();
    try {
        const result = await operation();
        if (interrupted) throw interruption();
        checks++;
        return result;
    } catch (error) {
        if (error?.exitCode === 130) throw error;
        throw Error(`${name}: ${error?.message ?? error}`, { cause: error });
    }
}

function combine(failure, error) {
    if (!failure) return error;
    return new AggregateError([failure, error], `${failure.message}; ${error.message}`);
}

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

function post(origin, input, timeout = 60000) {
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
            const chunks = [];
            response.on("data", chunk => chunks.push(chunk));
            response.on("end", () => {
                const text = Buffer.concat(chunks).toString("utf8");
                let result;
                try {
                    result = JSON.parse(text);
                } catch (error) {
                    reject(Error(`POST ${input.action} returned invalid JSON: ${error.message}`));
                    return;
                }
                if (!response.statusCode || response.statusCode >= 400) {
                    reject(Error(`POST ${input.action} failed (${response.statusCode}): ${result.error || text}`));
                    return;
                }
                resolve(result);
            });
            response.on("aborted", () => reject(Error(`POST ${input.action} was aborted.`)));
            response.on("error", reject);
        });
        req.setTimeout(timeout, () => req.destroy(Error(`POST ${input.action} timed out after ${timeout} ms.`)));
        req.on("error", reject);
        req.end(body);
    });
}

function get(url, timeout = 120000) {
    const target = new URL(url);
    return new Promise((resolve, reject) => {
        const req = request({
            hostname: target.hostname,
            port: target.port,
            path: `${target.pathname}${target.search}`,
            method: "GET",
            agent: false,
            headers: { Host: target.host, Connection: "close" },
        }, response => {
            const chunks = [];
            response.on("data", chunk => chunks.push(chunk));
            response.on("end", () => {
                const body = Buffer.concat(chunks);
                if (response.statusCode !== 200) {
                    reject(Error(`GET ${target.pathname} failed (${response.statusCode}).`));
                    return;
                }
                resolve({ body, headers: response.headers });
            });
            response.on("aborted", () => reject(Error(`GET ${target.pathname} was aborted.`)));
            response.on("error", reject);
        });
        req.setTimeout(timeout, () => req.destroy(Error(`GET ${target.pathname} timed out after ${timeout} ms.`)));
        req.on("error", reject);
        req.end();
    });
}

function startCompanion(downloads) {
    const child = spawn(process.execPath, [join(here, "server.js"), "--managed"], {
        cwd: here,
        env: {
            ...process.env,
            PLAYWRIGHT_BROWSERS_PATH: "0",
            DEVICE_LAB_DOWNLOADS: downloads,
        },
        stdio: ["pipe", "pipe", "pipe"],
    });
    const output = { stdout: "", stderr: "" };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdin.on("error", () => {});
    child.stderr.on("data", chunk => {
        output.stderr = (output.stderr + chunk).slice(-8192);
    });
    const exited = new Promise(resolve => {
        child.once("error", error => resolve({ error }));
        child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    let ready;
    const readyPromise = new Promise((resolve, reject) => {
        let settled = false;
        const fail = error => {
            if (settled) return;
            settled = true;
            reject(error);
        };
        child.stdout.on("data", chunk => {
            output.stdout = (output.stdout + chunk).slice(-8192);
            const match = output.stdout.match(/Device Lab: (http:\/\/127\.0\.0\.1:\d+\/)/);
            if (!match || settled) return;
            settled = true;
            resolve(new URL(match[1]));
        });
        child.once("error", fail);
        child.once("exit", (code, signal) => fail(Error(
            `Companion exited before listening (code ${code}, signal ${signal}). ${output.stderr}`,
        )));
    });
    ready = readyPromise;
    return { child, exited, ready, output };
}

async function stopCompanion(state) {
    if (!state) return;
    const { child } = state;
    if (child.exitCode === null && child.signalCode === null && !child.stdin.writableEnded)
        child.stdin.end();
    let result;
    try {
        result = await within(state.exited, 120000, "companion shutdown");
    } catch (error) {
        child.kill("SIGKILL");
        await state.exited;
        throw error;
    }
    if (result.error) throw result.error;
    assert.equal(result.signal, null, `Companion exited on ${result.signal}, expected exit code 0.`);
    assert.equal(result.code, 0, `Companion exit code was ${result.code}, expected 0; its listener must be gone.`);
}

function closeFixture(page) {
    if (!page) return Promise.resolve();
    if (page.verifyClose) return page.verifyClose;
    if (!page.listening) return Promise.resolve();
    page.verifyClose = new Promise((resolve, reject) => {
        page.close(error => error ? reject(error) : resolve());
    });
    page.closeAllConnections();
    return page.verifyClose;
}

function createFixture() {
    return createServer((req, res) => {
        res.setHeader("Cache-Control", "no-store");
        const path = new URL(req.url, "http://127.0.0.1").pathname;
        if (path === "/favicon.ico") {
            res.writeHead(204).end();
            return;
        }
        if (path !== "/") {
            res.writeHead(404).end();
            return;
        }
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(`<!doctype html>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width">
            <style>
                html,body{margin:0;width:100%;height:100%;background:white;overflow:hidden}
                #red{position:fixed;left:0;top:0;width:360px;height:200px;margin:0;padding:0;border:0;border-radius:0;background:transparent;color:transparent;appearance:none;-webkit-appearance:none}
                #red:active{background:transparent}
                #q{position:fixed;left:0;top:300px;width:360px;height:120px;margin:0;padding:0;border:0;border-radius:0;background:white;color:transparent;caret-color:transparent;font:48px sans-serif;appearance:none;-webkit-appearance:none}
            </style>
            <button id="red" type="button" aria-label="Turn red"></button>
            <input id="q" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false">
            <script>
                document.querySelector("#red").addEventListener("click", () => {
                    document.body.style.background = "#ff0000";
                });
                document.querySelector("#q").addEventListener("input", event => {
                    // The field keeps its own colour so the sample cannot read the
                    // page background the tap check painted red.
                    if (event.target.value === "ok") event.target.style.background = "#00ff00";
                });
            </script>
        `);
    });
}

function finishStream(stream) {
    if (stream.finished) return;
    stream.finished = true;
    for (const waiter of stream.waiters) {
        clearTimeout(waiter.timer);
        waiter.reject(stream.error || Error("The iOS frame stream ended before the expected frame."));
    }
    stream.waiters.clear();
    stream.resolveDone(stream);
}

function parseStreamChunk(stream, chunk) {
    stream.buffer = stream.buffer.length ? Buffer.concat([stream.buffer, chunk]) : chunk;
    while (true) {
        const headerEnd = stream.buffer.indexOf("\r\n\r\n");
        if (headerEnd < 0) return;
        const header = stream.buffer.subarray(0, headerEnd).toString("latin1");
        const match = /^--frame\r\nContent-Type: image\/jpeg\r\nContent-Length: (\d+)$/.exec(header);
        if (!match) throw Error("The iOS frame stream sent a malformed multipart header.");
        const length = Number(match[1]);
        const end = headerEnd + 4 + length;
        if (stream.buffer.length < end + 2) return;
        if (stream.buffer.subarray(end, end + 2).toString("latin1") !== "\r\n")
            throw Error("The iOS frame stream sent a malformed multipart terminator.");
        stream.parts++;
        stream.buffer = stream.buffer.subarray(end + 2);
        for (const waiter of [...stream.waiters]) {
            if (stream.parts < waiter.parts) continue;
            clearTimeout(waiter.timer);
            stream.waiters.delete(waiter);
            waiter.resolve();
        }
    }
}

function openFrameStream(origin, id) {
    return new Promise((resolve, reject) => {
        let stream;
        const req = request({
            hostname: origin.hostname,
            port: origin.port,
            path: `/ios-frames?id=${encodeURIComponent(id)}`,
            method: "GET",
            agent: false,
            headers: { Host: origin.host, Connection: "keep-alive" },
        }, response => {
            if (response.statusCode !== 200) {
                response.resume();
                reject(Error(`GET /ios-frames failed (${response.statusCode}).`));
                return;
            }
            if (!/^multipart\/x-mixed-replace; boundary=frame/.test(response.headers["content-type"] ?? "")) {
                response.resume();
                reject(Error("The iOS frame stream had the wrong Content-Type."));
                return;
            }
            stream = {
                req,
                response,
                buffer: Buffer.alloc(0),
                parts: 0,
                waiters: new Set(),
                aborted: false,
                finished: false,
                error: null,
            };
            stream.done = new Promise(done => { stream.resolveDone = done; });
            stream.abort = () => {
                stream.aborted = true;
                req.destroy();
            };
            response.on("data", chunk => {
                try {
                    parseStreamChunk(stream, chunk);
                } catch (error) {
                    stream.error = error;
                    stream.abort();
                    finishStream(stream);
                }
            });
            response.on("end", () => finishStream(stream));
            response.on("aborted", () => finishStream(stream));
            response.on("close", () => finishStream(stream));
            response.on("error", error => {
                if (!stream.aborted) stream.error = error;
                finishStream(stream);
            });
            resolve(stream);
        });
        req.on("error", error => {
            if (!stream) {
                reject(error);
                return;
            }
            if (!stream.aborted) stream.error = error;
            finishStream(stream);
        });
        req.end();
    });
}

function waitForParts(stream, parts, timeout, label) {
    if (stream.error) return Promise.reject(stream.error);
    if (stream.parts >= parts) return Promise.resolve();
    if (stream.finished) return Promise.reject(Error(`${label}: the stream ended after ${stream.parts} parts.`));
    return new Promise((resolve, reject) => {
        const waiter = { parts, resolve, reject };
        waiter.timer = setTimeout(() => {
            stream.waiters.delete(waiter);
            reject(Error(`${label} timed out after ${timeout} ms; received ${stream.parts} parts, expected ${parts}.`));
        }, timeout);
        stream.waiters.add(waiter);
    });
}

async function afterNextFrame(origin, id, operation, label) {
    const stream = await openFrameStream(origin, id);
    try {
        await waitForParts(stream, 1, 10000, `${label} initial frame`);
        const previous = stream.parts;
        const result = await operation();
        await waitForParts(stream, previous + 1, 20000, `${label} next frame`);
        return result;
    } finally {
        stream.abort();
        await stream.done;
    }
}

async function simctl(args) {
    try {
        await exec("/usr/bin/xcrun", ["simctl", ...args], { timeout: 30000 });
    } catch (error) {
        const detail = String(error.stderr || error.message).trim().split("\n")[0];
        throw Error(`simctl ${args.join(" ")} failed: ${detail}`);
    }
}

async function samplePixel(image, x, y, expectedWidth, expectedHeight) {
    const directory = await mkdtemp(join(tmpdir(), "device-lab-verify-ios-pane-"));
    try {
        const png = join(directory, "frame.png");
        const bmp = join(directory, "frame.bmp");
        await writeFile(png, image);
        await exec("/usr/bin/sips", ["-s", "format", "bmp", png, "--out", bmp]);
        const bitmap = await readFile(bmp);
        assert.equal(bitmap.toString("ascii", 0, 2), "BM", "sips did not produce a BMP.");
        assert.equal(bitmap.readUInt16LE(28), 32, "The sampled BMP was not 32-bit.");
        const offset = bitmap.readUInt32LE(10);
        const width = Math.abs(bitmap.readInt32LE(18));
        const signedHeight = bitmap.readInt32LE(22);
        const height = Math.abs(signedHeight);
        assert.equal(width, expectedWidth, `Screenshot width was ${width}, expected ${expectedWidth}.`);
        assert.equal(height, expectedHeight, `Screenshot height was ${height}, expected ${expectedHeight}.`);
        assert.ok(x >= 0 && x < width && y >= 0 && y < height, `Pixel (${x}, ${y}) was outside the screenshot.`);
        const row = signedHeight > 0 ? height - 1 - y : y;
        const pixel = offset + (row * width + x) * 4;
        const [b, g, r] = bitmap.subarray(pixel, pixel + 3);
        return { r, g, b };
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

async function findGreen(image, expectedWidth, expectedHeight) {
    const directory = await mkdtemp(join(tmpdir(), "device-lab-verify-ios-pane-"));
    try {
        const png = join(directory, "frame.png");
        const bmp = join(directory, "frame.bmp");
        await writeFile(png, image);
        await exec("/usr/bin/sips", ["-s", "format", "bmp", png, "--out", bmp]);
        const bitmap = await readFile(bmp);
        assert.equal(bitmap.toString("ascii", 0, 2), "BM", "sips did not produce a BMP.");
        const offset = bitmap.readUInt32LE(10);
        const width = Math.abs(bitmap.readInt32LE(18));
        const signedHeight = bitmap.readInt32LE(22);
        const height = Math.abs(signedHeight);
        assert.equal(width, expectedWidth, `Screenshot width was ${width}, expected ${expectedWidth}.`);
        assert.equal(height, expectedHeight, `Screenshot height was ${height}, expected ${expectedHeight}.`);
        // The keyboard can shift the page, so find the field's green rather
        // than assume where iOS put it.
        for (let y = 0; y < height; y += 2) {
            const row = signedHeight > 0 ? height - 1 - y : y;
            for (let x = 0; x < width; x += 2) {
                const pixel = offset + (row * width + x) * 4;
                if (bitmap[pixel] < 80 && bitmap[pixel + 1] > 200 && bitmap[pixel + 2] < 80) return { x, y };
            }
        }
        return null;
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

async function screenshot(origin, id) {
    const result = await post(origin, { action: "screenshot", id });
    assert.equal(typeof result.image, "string", "The screenshot action returned no image.");
    const image = Buffer.from(result.image, "base64");
    assert.ok(image.length >= 24 && image.subarray(0, 8).equals(pngSignature), "The screenshot was not a PNG.");
    return image;
}

function assertChromeAsset(response, label) {
    assert.equal(response.headers["content-type"], "image/png", `${label} had the wrong Content-Type.`);
    assert.ok(response.body.length > 1000, `${label} was only ${response.body.length} bytes, expected more than 1000.`);
}

async function main() {
    let directory;
    let failure;
    try {
        directory = await mkdtemp(join(tmpdir(), "device-lab-verify-ios-pane-"));
        const udid = await check("Simulator configuration", async () => {
            const value = (await readFile(idFile, "utf8")).trim();
            assert.match(value, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,
                "The configured Simulator UDID was invalid.");
            return value;
        });
        fixture = createFixture();
        await check("fixture startup", async () => {
            fixture.listen(0, "127.0.0.1");
            await once(fixture, "listening");
        });
        const url = `http://127.0.0.1:${fixture.address().port}/`;
        companion = startCompanion(directory);
        const origin = await check("companion startup", () => within(companion.ready, 15000, "companion startup"));
        const run = await check("open iOS preview", () => post(origin, {
            action: "run",
            panel: randomUUID(),
            mode: "ios",
            url,
            cpu: 1,
            network: "native",
        }, 240000));
        const id = run.id;
        assert.ok(typeof id === "string" && id.length > 0, "open iOS preview: the run returned no id.");
        const geometry = await check("frame descriptor", async () => {
            const frame = await post(origin, { action: "frame", id, image: false });
            assert.equal(frame.safari, true, "frame did not report safari:true.");
            assert.ok(Number.isFinite(frame.width) && frame.width > 0, `Invalid frame width: ${frame.width}.`);
            assert.ok(Number.isFinite(frame.height) && frame.height > 0, `Invalid frame height: ${frame.height}.`);
            assert.ok(frame.device && typeof frame.device.deviceType === "string", "frame returned no device descriptor.");
            assert.ok(frame.device.deviceType.startsWith("com.apple.CoreSimulator.SimDeviceType."),
                `Unexpected deviceType: ${frame.device.deviceType}`);
            assert.ok(Number.isFinite(frame.device.points?.width) && frame.device.points.width > 0,
                "frame returned no usable device.points.width.");
            return {
                deviceType: frame.device.deviceType,
                width: frame.width,
                height: frame.height,
                scale: frame.width / frame.device.points.width,
            };
        });
        const pixelAt = (x, y) => ({
            x: Math.round(x * geometry.scale),
            y: Math.round(y * geometry.scale),
        });
        const button = pixelAt(180, 100);
        const input = pixelAt(180, 360);
        await check("live frame stream", async () => {
            const stream = await openFrameStream(origin, id);
            const timer = setTimeout(() => stream.abort(), 4000);
            let dark = false;
            try {
                await simctl(["ui", udid, "appearance", "dark"]);
                dark = true;
                await simctl(["ui", udid, "appearance", "light"]);
                dark = false;
                await stream.done;
                assert.equal(stream.aborted, true, "The iOS frame stream ended before the four-second abort.");
                assert.ifError(stream.error);
                assert.ok(stream.parts >= 2, `The iOS frame stream delivered ${stream.parts} multipart parts, expected at least 2.`);
            } finally {
                clearTimeout(timer);
                if (dark) await simctl(["ui", udid, "appearance", "light"]).catch(() => {});
                stream.abort();
                await stream.done;
            }
            const light = await post(origin, { action: "frame", id, image: false });
            assert.equal(light.safari, true, "The post-stream frame did not report safari:true.");
        });
        await check("in-pane tap", async () => {
            await afterNextFrame(origin, id,
                () => post(origin, { action: "tap", id, x: button.x, y: button.y }), "tap");
            const pixel = await samplePixel(await screenshot(origin, id),
                button.x, button.y, geometry.width, geometry.height);
            assert.ok(pixel.r > 200 && pixel.g < 80 && pixel.b < 80,
                `Tap pixel (${button.x},${button.y}) was rgb(${pixel.r},${pixel.g},${pixel.b}), expected red.`);
        });
        await check("typing", async () => {
            await afterNextFrame(origin, id,
                () => post(origin, { action: "tap", id, x: input.x, y: input.y }), "input tap");
            await afterNextFrame(origin, id, () => post(origin, { action: "text", id, text: "ok" }), "typing");
            const found = await findGreen(await screenshot(origin, id), geometry.width, geometry.height);
            assert.ok(found, "Typing did not turn the focused field green.");
        });
        await check("scrolling", () => post(origin, { action: "scroll", id, dy: 400 }));
        const chrome = await check("Apple chrome manifest", async () => {
            const result = await post(origin, { action: "chrome", deviceType: geometry.deviceType });
            const manifest = result.chrome;
            assert.ok(manifest, "The chrome action returned no manifest.");
            assert.ok(manifest.bezel > 0, `Chrome bezel was ${manifest.bezel}, expected > 0.`);
            assert.ok(manifest.artwork > 0, `Chrome artwork was ${manifest.artwork}, expected > 0.`);
            assert.ok(typeof manifest.mask === "string" && manifest.mask.endsWith(".png"),
                `Chrome mask was ${manifest.mask}, expected a .png URL.`);
            for (const corner of ["topLeft", "topRight", "bottomLeft", "bottomRight"])
                assert.equal(typeof manifest.images?.[corner], "string", `Chrome manifest lacked images.${corner}.`);
            assert.ok(Array.isArray(manifest.buttons) && manifest.buttons.length > 0,
                "Chrome manifest contained no buttons.");
            return manifest;
        });
        await check("Apple chrome mask", async () => {
            assertChromeAsset(await get(new URL(chrome.mask, origin)), "Chrome mask");
        });
        await check("Apple chrome corner", async () => {
            assertChromeAsset(await get(new URL(chrome.images.topLeft, origin)), "Chrome topLeft");
        });
        const side = chrome.buttons.find(candidate => candidate.name === "volume-up")
            ?? chrome.buttons.find(candidate => candidate.image);
        await check("Apple chrome side button", async () => {
            assert.ok(side, "Chrome manifest contained no side button artwork.");
            assert.equal(typeof side.imageDown, "string", `${side.name} had no pressed artwork.`);
            assert.ok(Number.isInteger(side.usagePage) && Number.isInteger(side.usage),
                `${side.name} had no HID usage page and usage.`);
            assertChromeAsset(await get(new URL(side.image, origin)), `${side.name} artwork`);
            assertChromeAsset(await get(new URL(side.imageDown, origin)), `${side.name} pressed artwork`);
        });
        await check("side button press", async () => {
            const result = await post(origin, { action: "button", id, name: side.name });
            assert.deepEqual(result, { input: "button", name: side.name });
        });
        const toggle = chrome.buttons.find(candidate => candidate.type === "switch"
            && Number.isInteger(candidate.usagePage) && Number.isInteger(candidate.usage));
        const ringerMuted = async () => {
            try {
                const { stdout } = await exec("/usr/bin/xcrun",
                    ["simctl", "spawn", udid, "defaults", "read", "com.apple.springboard", "SBRingerMuted"],
                    { timeout: 30000 });
                return stdout.trim() === "1";
            } catch {
                return false;
            }
        };
        if (toggle) await check("mute switch toggles", async () => {
            const before = await ringerMuted();
            await post(origin, { action: "button", id, name: toggle.name });
            let after = before;
            for (let attempt = 0; attempt < 10 && after === before; attempt++) {
                await new Promise(done => setTimeout(done, 200));
                after = await ringerMuted();
            }
            assert.equal(after, !before, "The mute switch did not change the device's ringer state.");
            await post(origin, { action: "button", id, name: toggle.name });
            let restored = after;
            for (let attempt = 0; attempt < 10 && restored === after; attempt++) {
                await new Promise(done => setTimeout(done, 200));
                restored = await ringerMuted();
            }
            assert.equal(restored, before, "The mute switch did not toggle back to the state it started in.");
        });
        await check("side button reaches the device", async () => {
            // Safari swallows the volume HUD, so the device's own log is the
            // proof that the host HID arrived as a real hardware key.
            const page = `0x${side.usagePage.toString(16).toUpperCase()}`;
            const usage = `0x${side.usage.toString(16).toUpperCase()}`;
            const pressed = new RegExp(`page:${page} usage:${usage} downEvent:1`);
            for (let attempt = 0; attempt < 6; attempt++) {
                const { stdout } = await exec("/usr/bin/xcrun", [
                    "simctl", "spawn", udid, "log", "show", "--last", "30s",
                    "--style", "compact", "--predicate", 'process == "backboardd"',
                ], { timeout: 90000 });
                if (pressed.test(stdout)) return;
                await new Promise(done => setTimeout(done, 400));
            }
            throw Error(`The device logged no ${side.name} press (${page}/${usage}).`);
        });
    } catch (error) {
        failure = error;
    } finally {
        if (companion) {
            try {
                await stopCompanion(companion);
                checks++;
            } catch (error) {
                failure = combine(failure, Error(`companion shutdown: ${error.message}`));
                if (companion.child.exitCode === null && companion.child.signalCode === null) {
                    companion.child.kill("SIGKILL");
                    await companion.exited;
                }
            }
        }
        try {
            await closeFixture(fixture);
        } catch (error) {
            failure = combine(failure, Error(`fixture shutdown: ${error.message}`));
        }
        if (directory) {
            try {
                await rm(directory, { recursive: true, force: true });
            } catch (error) {
                failure = combine(failure, Error(`temporary cleanup: ${error.message}`));
            }
        }
    }
    if (failure) throw failure;
    if (interrupted) throw interruption();
    console.log(`IOS_PANE_OK ${checks} checks passed`);
}

process.once("SIGINT", () => {
    interrupted = true;
    if (companion && companion.child.exitCode === null && companion.child.signalCode === null
        && !companion.child.stdin.writableEnded)
        companion.child.stdin.end();
    closeFixture(fixture).catch(() => {});
});

try {
    await main();
} catch (error) {
    if (!interrupted) {
        process.stderr.write(`IOS_PANE_FAILED ${error?.message ?? error}\n`);
        process.exitCode = 1;
    }
}
if (interrupted) process.exitCode = 130;
