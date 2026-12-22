import { execFile } from "node:child_process";
import { access, readdir } from "node:fs/promises";
import { basename, join } from "node:path";

const maximum = 1024 * 1024;
const udidPattern = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const simulatorBundle = "com.apple.iphonesimulator";
const deviceHubBundle = "com.apple.dt.Devices";
const defaultDeveloperDir = "/Applications/Xcode.app/Contents/Developer";
const notFoundMessage = "Apple's Simulator app was not found. Install Xcode, which includes Simulator.app, or set DEVICE_LAB_SIMULATOR_APP.";
let cachedLaunch;

function execute(file, args, { signal, env = process.env, label = file } = {}) {
    return new Promise((resolve, reject) => {
        execFile(file, args, { timeout: 30000, maxBuffer: maximum, encoding: "utf8", signal, env }, (error, stdout, stderr) => {
            if (!error) return resolve(stdout);
            if (signal?.aborted)
                return reject(signal.reason instanceof Error ? signal.reason : Error("Simulator app launch cancelled."));
            const detail = String(stderr).trim().split(/\r?\n/)[0] || error.message;
            const failure = Error(`${label} failed: ${detail}`);
            failure.stderr = String(stderr);
            reject(failure);
        });
    });
}

function bundleFor(path) {
    const name = basename(path);
    if (name === "Simulator.app") return simulatorBundle;
    if (name === "DeviceHub.app") return deviceHubBundle;
    return null;
}

function abortError(signal) {
    return signal.reason instanceof Error ? signal.reason : Error("Simulator app launch cancelled.");
}

export async function developerDirectory({ env = process.env, run = execute, signal } = {}) {
    let directory = env.DEVICE_LAB_DEVELOPER_DIR;
    if (!directory) {
        try {
            directory = (await run("/usr/bin/xcode-select", ["-p"], { env, signal })).trim();
        } catch {
            directory = "";
        }
    }
    return directory || defaultDeveloperDir;
}

export async function simulatorAppCandidates({
    env = process.env,
    listDir = readdir,
    exists = access,
    run = execute,
    signal,
} = {}) {
    const candidates = [];
    const seen = new Set();
    const add = async (path, bundle = bundleFor(path)) => {
        if (seen.has(path)) return;
        try {
            if ((await exists(path)) === false) return;
        } catch {
            return;
        }
        seen.add(path);
        candidates.push({ path, bundle });
    };

    if (env.DEVICE_LAB_SIMULATOR_APP) await add(env.DEVICE_LAB_SIMULATOR_APP);

    const developerDir = await developerDirectory({ env, run, signal });
    await add(join(developerDir, "Applications", "Simulator.app"), simulatorBundle);
    await add(join(developerDir, "..", "Applications", "Simulator.app"), simulatorBundle);
    await add(join(developerDir, "..", "Applications", "DeviceHub.app"), deviceHubBundle);
    await add("/Applications/Simulator.app", simulatorBundle);
    await add("/System/Applications/Simulator.app", simulatorBundle);

    let entries = [];
    try {
        entries = await listDir("/Applications");
    } catch {}
    const xcodeApps = entries
        .filter(name => name.startsWith("Xcode") && name.endsWith(".app"))
        .sort();
    for (const name of xcodeApps) {
        const xcodePath = join("/Applications", name);
        await add(join(xcodePath, "Contents", "Developer", "Applications", "Simulator.app"), simulatorBundle);
        await add(join(xcodePath, "Contents", "Applications", "Simulator.app"), simulatorBundle);
        await add(join(xcodePath, "Contents", "Applications", "DeviceHub.app"), deviceHubBundle);
    }
    return candidates;
}

function argsFor(launch, udid) {
    if (launch.path) {
        if (launch.bundle === deviceHubBundle) return ["-a", launch.path];
        return ["-a", launch.path, "--args", "-CurrentDeviceUDID", udid];
    }
    if (launch.bundle === deviceHubBundle) return ["-b", deviceHubBundle];
    return ["-b", simulatorBundle, "--args", "-CurrentDeviceUDID", udid];
}

export async function showSimulator(udid, {
    env = process.env,
    listDir = readdir,
    exists = access,
    run = execute,
    signal,
} = {}) {
    if (typeof udid !== "string" || !udidPattern.test(udid)) throw Error("Invalid Simulator UDID.");
    if (signal?.aborted) throw abortError(signal);

    const open = env.DEVICE_LAB_OPEN || "/usr/bin/open";
    const fallbacks = [{ bundle: simulatorBundle }, { bundle: deviceHubBundle }];
    const cached = cachedLaunch;
    const candidates = cached ? [cached] : await simulatorAppCandidates({ env, listDir, exists, run, signal });
    const attempts = [
        ...candidates,
        ...fallbacks.filter(fallback => !cached || cached.path || cached.bundle !== fallback.bundle),
    ];
    let everyStderr = true;
    let lastDetail = "";

    for (const launch of attempts) {
        try {
            await run(open, argsFor(launch, udid), { env, signal });
            cachedLaunch = launch;
            return launch;
        } catch (error) {
            if (signal?.aborted) throw abortError(signal);
            const stderr = String(error?.stderr ?? "");
            const detail = stderr.trim().split(/\r?\n/)[0];
            if (!detail) everyStderr = false;
            lastDetail = detail;
        }
    }
    throw Error(notFoundMessage + (everyStderr && lastDetail ? ` (last detail: ${lastDetail})` : ""));
}
