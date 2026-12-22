import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { progressStream } from "./progress.js";

const defaultIdFile = process.env.DEVICE_LAB_SIMULATOR_ID_FILE || new URL(".simulator-id", import.meta.url);
const defaultDeviceType = "com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini";
const maximum = 32 * 1024 * 1024;
const udidPattern = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function execute(file, args, { timeout = 20000, signal, label = file, progress, phase = "downloading" } = {}) {
    return new Promise((resolve, reject) => {
        const stream = progress ? progressStream(progress, phase) : null;
        const child = execFile(file, args, { timeout, maxBuffer: maximum, encoding: "utf8", signal }, (error, stdout, stderr) => {
            stream?.end();
            if (!error) return resolve(stdout);
            if (signal?.aborted)
                return reject(signal.reason instanceof Error ? signal.reason : Error("Simulator setup cancelled."));
            const detail = String(stderr).trim().split("\n")[0] || error.message;
            reject(Error(`${label} failed: ${detail}`));
        });
        if (stream) {
            child.stdout?.on("data", chunk => stream.push(chunk));
            child.stderr?.on("data", chunk => stream.push(chunk));
        }
    });
}

const xcrun = process.env.DEVICE_LAB_XCRUN || "/usr/bin/xcrun";
const simctl = (args, options = {}) => execute(xcrun, ["simctl", ...args], {
    ...options, label: `simctl ${args[0]}`,
});

const downloadIOSRuntime = (options = {}) => execute("/usr/bin/xcodebuild", ["-downloadPlatform", "iOS"], {
    timeout: 30 * 60 * 1000, ...options, label: "iOS runtime download", phase: "downloading",
});

async function configuredId(idFile) {
    let id;
    try {
        id = (await readFile(idFile, "utf8")).trim();
    } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
    }
    if (!udidPattern.test(id)) throw Error("Invalid UDID in .simulator-id.");
    return id.toUpperCase();
}

async function writeConfigured(idFile, id) {
    await writeFile(idFile, `${id}\n`, { mode: 0o600 });
}

async function readState(idFile, run, signal) {
    const [deviceOutput, runtimeOutput, deviceTypeOutput, configured] = await Promise.all([
        run(["list", "devices", "available", "--json"], { signal }),
        run(["list", "runtimes", "--json"], { signal }),
        run(["list", "devicetypes", "--json"], { signal }),
        configuredId(idFile),
    ]);
    const runtimeGroups = JSON.parse(deviceOutput).devices ?? {};
    const runtimes = JSON.parse(runtimeOutput).runtimes ?? [];
    const catalogTypes = JSON.parse(deviceTypeOutput).devicetypes ?? [];
    const runtimeNames = new Map(runtimes.map(runtime => [runtime.identifier, runtime.name]));
    const devices = Object.entries(runtimeGroups).flatMap(([runtimeIdentifier, items]) =>
        runtimeIdentifier.includes(".iOS-") ? items.map(device => ({
            udid: device.udid,
            name: device.name,
            state: device.state,
            deviceTypeIdentifier: device.deviceTypeIdentifier,
            runtimeIdentifier,
            runtimeName: runtimeNames.get(runtimeIdentifier) ?? runtimeIdentifier,
        })) : []);
    const types = new Map();
    const addType = type => {
        if (type.identifier && type.name && !types.has(type.identifier)) {
            types.set(type.identifier, { identifier: type.identifier, name: type.name });
        }
    };
    for (const type of catalogTypes) {
        if (type.productFamily === "iPhone" || type.productFamily === "iPad") addType(type);
    }
    for (const runtime of runtimes) {
        if (!runtime.identifier?.includes(".iOS-")) continue;
        for (const type of runtime.supportedDeviceTypes ?? []) {
            if (type.productFamily && type.productFamily !== "iPhone" && type.productFamily !== "iPad") continue;
            addType(type);
        }
    }
    return {
        configured,
        devices,
        runtimes,
        deviceTypes: [...types.values()].sort((a, b) => a.name.localeCompare(b.name)),
    };
}

function publicInventory(state) {
    return { configured: state.configured, devices: state.devices, deviceTypes: state.deviceTypes };
}

export async function simulatorInventory({ idFile = defaultIdFile, run = simctl, signal } = {}) {
    return publicInventory(await readState(idFile, run, signal));
}

export async function resolveSimulator({ udid, idFile = defaultIdFile, run = simctl, signal } = {}) {
    if (udid !== undefined && udid !== "" && (typeof udid !== "string" || !udidPattern.test(udid)))
        throw Error("Invalid Simulator UDID.");
    const state = await readState(idFile, run, signal);
    const id = (udid || state.configured || "").toUpperCase();
    if (!id) throw Error("iOS Simulator is optional. Open Device Lab and create or choose a Simulator, or ask the agent to install one. Device emulation needs no iOS download.");
    const device = state.devices.find(item => item.udid.toUpperCase() === id);
    if (!device) throw Error(udid ? "The selected Simulator is not installed or available. Open Device Lab and choose another UDID, or create a Simulator." : "The configured Simulator is not installed or available. Open Device Lab and create or choose a Simulator.");
    return device;
}

export async function selectSimulator({ udid, idFile = defaultIdFile, run = simctl, signal } = {}) {
    if (typeof udid !== "string" || !udidPattern.test(udid)) throw Error("Invalid Simulator UDID.");
    const device = await resolveSimulator({ udid, idFile, run, signal });
    await writeConfigured(idFile, device.udid);
    return device;
}

// Keep a warm Simulator fast to reopen, then hand the memory back. Only a
// booted Device Lab device is ours to shut down.
export async function shutdownSimulator({ idFile = defaultIdFile, run = simctl, signal } = {}) {
    const state = await readState(idFile, run, signal);
    const configured = String(state.configured ?? "").toUpperCase();
    const device = state.devices.find(item => item.udid.toUpperCase() === configured);
    if (!device || device.state !== "Booted" || !device.name.startsWith("Device Lab — ")) return null;
    await run(["shutdown", device.udid], { signal });
    return device.udid;
}

function compatibleRuntimes(state, deviceType) {
    return state.runtimes.filter(runtime => runtime.isAvailable && runtime.identifier?.includes(".iOS-")
        && runtime.supportedDeviceTypes?.some(type => type.identifier === deviceType))
        .sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }));
}

export async function installSimulator({
    deviceType = defaultDeviceType,
    download = false,
    idFile = defaultIdFile,
    run = simctl,
    downloadRuntime = downloadIOSRuntime,
    signal,
    progress = () => {},
} = {}) {
    if (typeof deviceType !== "string" || !deviceType.startsWith("com.apple.CoreSimulator.SimDeviceType."))
        throw Error("Invalid Simulator device type.");
    if (typeof download !== "boolean") throw Error("Simulator download approval must be a boolean.");
    progress({ phase: "checking" });
    let state = await readState(idFile, run, signal);
    const configured = state.devices.find(item => item.udid.toUpperCase() === state.configured);
    if (configured?.deviceTypeIdentifier === deviceType) {
        progress({ phase: "ready", percent: 100 });
        return { ...configured, created: false };
    }
    const existing = state.devices.find(item => item.name.startsWith("Device Lab — ") && item.deviceTypeIdentifier === deviceType);
    if (existing) {
        await writeConfigured(idFile, existing.udid);
        progress({ phase: "ready", percent: 100 });
        return { ...existing, created: false };
    }
    let type = state.deviceTypes.find(item => item.identifier === deviceType);
    let runtime = compatibleRuntimes(state, deviceType)[0];
    if ((!type || !runtime) && download) {
        progress({ phase: "downloading" });
        await downloadRuntime({ signal, progress });
        progress({ phase: "checking" });
        state = await readState(idFile, run, signal);
        type = state.deviceTypes.find(item => item.identifier === deviceType);
        runtime = compatibleRuntimes(state, deviceType)[0];
    }
    if (!type) throw Error("Unknown iOS Simulator model. List the available models and choose one.");
    const name = `Device Lab — ${type.name}`;
    if (!runtime) throw Error(`No compatible iOS runtime is available for ${type.name}. Approve the iOS runtime download in Device Lab or ask the agent to install it. Device emulation needs no iOS download.`);
    progress({ phase: "creating" });
    const output = await run(["create", name, deviceType, runtime.identifier], { signal, timeout: 60000 });
    const udid = output.trim();
    if (!udidPattern.test(udid)) throw Error("simctl create returned an invalid Simulator UDID.");
    await writeConfigured(idFile, udid);
    progress({ phase: "ready", percent: 100 });
    return {
        udid: udid.toUpperCase(), name, state: "Shutdown", deviceTypeIdentifier: deviceType,
        runtimeIdentifier: runtime.identifier, runtimeName: runtime.name, created: true,
    };
}
