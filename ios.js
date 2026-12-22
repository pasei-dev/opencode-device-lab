import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitForSafariLoad } from "./wir.js";
import { resolveSimulator } from "./simulator.js";
import { developerDirectory, showSimulator } from "./simulator-app.js";
import { pngDimensions } from "./png.js";
import { frameScale, startFrames } from "./frames.js";
import { sendButton, sendDrag, sendKey, sendTap, sendText } from "./input.js";

const maximum = 32 * 1024 * 1024;
let active = false;
let lease;
let leaseReady;
let leaseUsers = 0;
const cancellations = new Set();

function run(file, args, { timeout, label = file, encoding = "utf8", signal }) {
    return new Promise((resolve, reject) => {
        execFile(file, args, { timeout, maxBuffer: maximum, encoding, signal }, (error, stdout, stderr) => {
            if (!error) return resolve(stdout);
            if (signal?.aborted)
                return reject(signal.reason instanceof Error ? signal.reason : Error("Device Lab is shutting down."));
            const detail = String(stderr).trim().split("\n")[0] || error.message;
            const reason = error.killed ? `${label} timed out after ${timeout} ms.` : `${label} failed: ${detail}`;
            reject(Error(reason));
        });
    });
}

const xcrun = process.env.DEVICE_LAB_XCRUN || "/usr/bin/xcrun";
const simctl = (args, options) => run(xcrun, ["simctl", ...args], { ...options, label: `simctl ${args[0]}` });

async function acquire() {
    if (!leaseReady) {
        // The kernel releases this exclusive loopback binding even after a crash.
        const server = createServer(socket => socket.destroy());
        lease = server;
        leaseReady = (async () => {
            try {
                server.listen({ host: "127.0.0.1", port: 41740, exclusive: true });
                await once(server, "listening");
            } catch (error) {
                lease = undefined;
                leaseReady = undefined;
                if (error.code === "EADDRINUSE") throw Error("Simulator is already in use (port 41740).");
                throw error;
            }
        })();
    }
    const ready = leaseReady;
    leaseUsers++;
    try {
        await ready;
    } catch (error) {
        leaseUsers--;
        throw error;
    }
    let released = false;
    return async () => {
        if (released) return;
        released = true;
        leaseUsers--;
        if (leaseUsers === 0) {
            const server = lease;
            lease = undefined;
            leaseReady = undefined;
            await new Promise(resolve => server.close(resolve));
        }
    };
}

// The stream delivers as soon as the display changes; a screen that has not
// changed since boot still gets one frame, so this only waits out startup.
function firstFrame(stream, signal, timeout = 4000) {
    if (!stream) return Promise.resolve(undefined);
    const current = stream.latest();
    if (current) return Promise.resolve(current);
    return new Promise(resolve => {
        const finish = frame => {
            clearTimeout(timer);
            unsubscribe();
            signal?.removeEventListener("abort", abort);
            resolve(frame);
        };
        const abort = () => finish(undefined);
        const timer = setTimeout(() => finish(undefined), timeout);
        const unsubscribe = stream.subscribe(finish);
        signal?.addEventListener("abort", abort, { once: true });
    });
}

export function leaseSimulator() {
    return acquire();
}

export function cancelSafari() {
    for (const controller of cancellations) controller.abort(Error("Device Lab is shutting down."));
}

export async function openSafari(url, { udid: selected } = {}) {
    const target = new URL(url);
    if (!["http:", "https:"].includes(target.protocol) || target.username || target.password)
        throw Error("Use an HTTP or HTTPS address without credentials.");
    if (active) throw Error("Simulator is already open in this process.");
    active = true;
    const controller = new AbortController();
    const { signal } = controller;
    cancellations.add(controller);
    let release;
    let udid;
    let device;
    let developer;
    let width;
    let height;
    let closed = false;
    let closePromise;
    let stream;
    const stop = () => {
        if (closePromise) return closePromise;
        closePromise = (async () => {
            closed = true;
            stream?.stop();
            try {
                await release?.();
            } finally {
                cancellations.delete(controller);
                active = false;
            }
        })();
        return closePromise;
    };
    // A full-resolution Simulator capture costs about a second, so the live
    // frame is JPEG and the saved screenshot stays lossless PNG.
    const capture = async (type = "jpeg") => {
        const directory = await mkdtemp(join(tmpdir(), "device-lab-ios-"));
        const file = join(directory, `frame.${type}`);
        try {
            await simctl(["io", udid, "screenshot", `--type=${type}`, "--display", "internal", file], { timeout: 30000, signal });
            return await readFile(file);
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    };
    try {
        release = await acquire();
        developer = await developerDirectory({ signal }).catch(() => undefined);
        device = await resolveSimulator({ udid: selected });
        udid = device.udid;
        if (device.state !== "Booted") {
            try {
                await simctl(["boot", udid], { timeout: 60000, signal });
            } catch (error) {
                const current = await resolveSimulator({ udid }).catch(() => null);
                if (current?.state !== "Booted") throw error;
            }
        }
        await simctl(["bootstatus", udid, "-b"], { timeout: 180000, signal });
        const socketPath = (await simctl(["spawn", udid, "launchctl", "getenv", "RWI_LISTEN_SOCKET"], { timeout: 30000, signal })).trim();
        if (!socketPath.endsWith("/com.apple.webinspectord_sim.socket"))
            throw Error("Safari Web Inspector socket is unavailable.");
        await waitForSafariLoad({
            socketPath,
            url: target.href,
            signal,
            // The attached tab performs the measured navigation; do not request the target twice on a cold start.
            navigate: navigateSignal => simctl(["launch", udid, "com.apple.mobilesafari"], { timeout: 30000, signal: navigateSignal }),
        });
        stream = await startFrames({ udid, signal, ...(developer ? { developer } : {}) }).catch(() => undefined);
        const first = await firstFrame(stream, signal);
        if (first) ({ width, height } = { width: Math.round(first.width / frameScale), height: Math.round(first.height / frameScale) });
        else ({ width, height } = pngDimensions(await capture()));
    } catch (error) {
        await stop().catch(() => {});
        throw error;
    }
    return {
        frame: async () => {
            if (closed) throw Error("Simulator session is closed.");
            const live = stream?.latest();
            if (live) return live.image;
            return capture("jpeg");
        },
        screenshot: async () => {
            if (closed) throw Error("Simulator session is closed.");
            return capture("png");
        },
        tap: async ({ x, y }) => {
            if (closed) throw Error("Simulator session is closed.");
            return sendTap({ udid, x, y, width, height, developer, signal });
        },
        text: async ({ text }) => {
            if (closed) throw Error("Simulator session is closed.");
            return sendText({ udid, text, developer, signal });
        },
        button: async ({ page, usage, type }) => {
            if (closed) throw Error("Simulator session is closed.");
            if (type !== "switch") return sendButton({ udid, page, usage, developer, signal });
            // Volume and power are momentary; the mute switch holds a position,
            // so the next click has to select the other one.
            const muted = await simctl(["spawn", udid, "defaults", "read", "com.apple.springboard", "SBRingerMuted"],
                { timeout: 15000, signal }).then(value => value.trim() === "1").catch(() => false);
            return sendButton({ udid, page, usage, edge: muted ? "down" : "up", developer, signal });
        },
        key: async ({ key }) => {
            if (closed) throw Error("Simulator session is closed.");
            return sendKey({ udid, key, developer, signal });
        },
        drag: async ({ from, to, steps, ms }) => {
            if (closed) throw Error("Simulator session is closed.");
            return sendDrag({ udid, from, to, width, height, steps, ms, developer, signal });
        },
        show: async () => {
            if (closed) throw Error("Simulator session is closed.");
            await showSimulator(udid, { signal });
        },
        frames: () => (closed ? undefined : stream),
        close: stop,
        width,
        height,
        device,
        udid,
    };
}
