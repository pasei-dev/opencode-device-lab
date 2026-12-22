import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitForSafariLoad } from "./wir.js";
import { resolveSimulator } from "./simulator.js";
import { pngDimensions } from "./png.js";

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
    let booted = false;
    let udid;
    let width;
    let height;
    let closed = false;
    let closePromise;
    const stop = () => {
        if (closePromise) return closePromise;
        closePromise = (async () => {
            closed = true;
            try {
                if (booted) {
                    const device = await resolveSimulator({ udid }).catch(() => null);
                    if (device?.state === "Booted")
                        await simctl(["shutdown", udid], { timeout: 60000 });
                }
            } finally {
                try {
                    await release?.();
                } finally {
                    cancellations.delete(controller);
                    active = false;
                }
            }
        })();
        return closePromise;
    };
    const capture = async () => {
        const directory = await mkdtemp(join(tmpdir(), "device-lab-ios-"));
        const file = join(directory, "frame.png");
        try {
            await simctl(["io", udid, "screenshot", "--type=png", "--display", "internal", file], { timeout: 30000, signal });
            return await readFile(file);
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    };
    try {
        release = await acquire();
        const device = await resolveSimulator({ udid: selected });
        udid = device.udid;
        if (device.state !== "Booted") {
            try {
                await simctl(["boot", udid], { timeout: 60000, signal });
                booted = true;
            } catch (error) {
                const current = await resolveSimulator({ udid }).catch(() => null);
                if (current?.state !== "Booted") throw error;
                booted = true;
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
        const image = await capture();
        ({ width, height } = pngDimensions(image));
    } catch (error) {
        await stop().catch(() => {});
        throw error;
    }
    return {
        frame: async () => {
            if (closed) throw Error("Simulator session is closed.");
            return capture();
        },
        show: async () => {
            if (closed) throw Error("Simulator session is closed.");
            await run("/usr/bin/open", ["-a", "Simulator", "--args", "-CurrentDeviceUDID", udid], { timeout: 30000, label: "open Simulator", signal });
        },
        close: stop,
        width,
        height,
    };
}
