import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";

const name = "Device Lab — iPhone 13 mini";
const type = "com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini";
const idFile = process.env.DEVICE_LAB_SIMULATOR_ID_FILE || new URL(".simulator-id", import.meta.url);
const maximum = 32 * 1024 * 1024;
let active = false;

function run(file, args, { timeout, label = file, encoding = "utf8" }) {
    return new Promise((resolve, reject) => {
        execFile(file, args, { timeout, maxBuffer: maximum, encoding }, (error, stdout, stderr) => {
            if (!error) return resolve(stdout);
            const detail = String(stderr).trim().split("\n")[0] || error.message;
            const reason = error.killed ? `${label} timed out after ${timeout} ms.` : `${label} failed: ${detail}`;
            reject(Error(reason, { cause: error }));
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
    if (!device) throw Error(`Simulator ${id} from .simulator-id is not installed or not available.`);
    if (device.name !== name || device.deviceTypeIdentifier !== type)
        throw Error(`Simulator ${id} is "${device.name}" (${device.deviceTypeIdentifier}), not "${name}".`);
    return device;
}

async function acquire() {
    // The kernel releases this exclusive loopback binding even after a crash.
    const lease = createServer(socket => socket.destroy());
    try {
        lease.listen({ host: "127.0.0.1", port: 41740, exclusive: true });
        await once(lease, "listening");
    } catch (error) {
        if (error.code === "EADDRINUSE") throw Error("Simulator is already in use (port 41740).");
        throw error;
    }
    return () => new Promise(resolve => lease.close(resolve));
}

export async function openSafari(url) {
    const target = new URL(url);
    if (!["http:", "https:"].includes(target.protocol) || target.username || target.password)
        throw Error("Use an HTTP or HTTPS address without credentials.");
    if (active) throw Error("Simulator is already open in this process.");
    active = true;
    let release;
    let booted = false;
    let udid;
    let closed = false;
    const stop = async () => {
        if (closed) return;
        closed = true;
        try {
            if (booted) {
                const device = await dedicated().catch(() => null);
                if (device?.state === "Booted")
                    await simctl(["shutdown", udid], { timeout: 60000 });
            }
        } finally {
            await release?.();
            active = false;
        }
    };
    const capture = async () => {
        const directory = await mkdtemp(join(tmpdir(), "device-lab-ios-"));
        const file = join(directory, "frame.png");
        try {
            await simctl(["io", udid, "screenshot", "--type=png", "--display", "internal", file], { timeout: 30000 });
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
                await simctl(["boot", udid], { timeout: 60000 });
                booted = true;
            } catch (error) {
                const current = (await listing()).find(item => item.udid === udid);
                if (current?.state !== "Booted") throw error;
            }
        }
        await simctl(["bootstatus", udid, "-b"], { timeout: 180000 });
        // openurl returns before Safari renders, and white chrome can be stable during first launch.
        const baseline = await capture();
        await simctl(["openurl", udid, target.href], { timeout: 30000 });
        const opened = Date.now();
        let previous = baseline;
        let changed = false;
        const deadline = opened + 45000;
        while (Date.now() < deadline) {
            const current = await capture();
            if (!changed && current.equals(baseline)) continue;
            changed = true;
            if (current.equals(previous) && Date.now() - opened >= 15000) break;
            previous = current;
        }
        if (!changed) throw Error("Safari did not render a new frame within 45 seconds.");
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
            await run("/usr/bin/open", ["-a", "Simulator", "--args", "-CurrentDeviceUDID", udid], { timeout: 30000, label: "open Simulator" });
        },
        close: stop,
    };
}
