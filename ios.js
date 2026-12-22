import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitForSafariLoad } from "./wir.js";

const name = "Device Lab — iPhone 13 mini";
const type = "com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini";
const idFile = process.env.DEVICE_LAB_SIMULATOR_ID_FILE || new URL(".simulator-id", import.meta.url);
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

const simctl = (args, options) => run("/usr/bin/xcrun", ["simctl", ...args], { ...options, label: `simctl ${args[0]}` });

async function listing() {
    const output = await simctl(["list", "devices", "available", "--json"], { timeout: 20000 });
    return Object.values(JSON.parse(output).devices).flat();
}

async function dedicated() {
    let id;
    try {
        id = (await readFile(idFile, "utf8")).trim();
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
        throw Error("Apple Simulator is optional. Install an iOS runtime and run npm run setup:ios. Emulation needs no download.");
    }
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
        throw Error("Invalid UDID in .simulator-id.");
    const device = (await listing()).find(item => item.udid === id.toUpperCase());
    if (!device) throw Error("The configured Simulator is not installed or available.");
    if (device.name !== name || device.deviceTypeIdentifier !== type)
        throw Error(`The configured Simulator is "${device.name}" (${device.deviceTypeIdentifier}), not "${name}".`);
    return device;
}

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

export async function openSafari(url) {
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
    let closed = false;
    let closePromise;
    const stop = () => {
        if (closePromise) return closePromise;
        closePromise = (async () => {
            closed = true;
            try {
                if (booted) {
                    const device = await dedicated().catch(() => null);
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
        const device = await dedicated();
        udid = device.udid;
        if (device.state !== "Booted") {
            try {
                await simctl(["boot", udid], { timeout: 60000, signal });
                booted = true;
            } catch (error) {
                const current = (await listing()).find(item => item.udid === udid);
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
    };
}
