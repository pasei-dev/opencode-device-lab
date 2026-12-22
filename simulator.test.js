import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import {
    installSimulator,
    resolveSimulator,
    selectSimulator,
    shutdownSimulator,
    simulatorInventory,
} from "./simulator.js";

const udid = "123e4567-e89b-42d3-a456-426614174000";
const type = "com.apple.CoreSimulator.SimDeviceType.iPhone-15-Pro";
const typeName = "iPhone 15 Pro";
const deviceName = `Device Lab — ${typeName}`;

async function scratch(t) {
    const directory = await mkdtemp(join(tmpdir(), "device-lab-simulator-test-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return pathToFileURL(join(directory, ".simulator-id"));
}

function runtime(version, { available = true, types = [{ identifier: type, name: typeName }] } = {}) {
    return {
        isAvailable: available,
        identifier: `com.apple.CoreSimulator.SimRuntime.iOS-${version.replaceAll(".", "-")}`,
        name: `iOS ${version}`,
        version,
        supportedDeviceTypes: types,
    };
}

function device(overrides = {}) {
    return {
        udid,
        name: deviceName,
        state: "Shutdown",
        deviceTypeIdentifier: type,
        runtimeIdentifier: runtime("17.0").identifier,
        ...overrides,
    };
}

function harness({ devices = [], runtimes = [], deviceTypes = [] } = {}) {
    const state = { devices, runtimes, deviceTypes };
    const calls = [];
    async function run(args, options = {}) {
        calls.push({ args, options });
        if (args[0] === "list" && args[1] === "devices") {
            const groups = {};
            for (const item of state.devices) {
                const key = item.runtimeIdentifier ?? runtime("17.0").identifier;
                (groups[key] ??= []).push({
                    udid: item.udid,
                    name: item.name,
                    state: item.state,
                    deviceTypeIdentifier: item.deviceTypeIdentifier,
                });
            }
            return JSON.stringify({ devices: groups });
        }
        if (args[0] === "list" && args[1] === "runtimes") {
            return JSON.stringify({ runtimes: state.runtimes });
        }
        if (args[0] === "list" && args[1] === "devicetypes") {
            return JSON.stringify({ devicetypes: state.deviceTypes });
        }
        if (args[0] === "create") {
            const [, name, deviceTypeIdentifier, runtimeIdentifier] = args;
            state.devices.push({ udid, name, state: "Shutdown", deviceTypeIdentifier, runtimeIdentifier });
            return `${udid}\n`;
        }
        if (args[0] === "shutdown") {
            const target = state.devices.find(item => item.udid === args[1]);
            if (!target) throw Error(`Unexpected fake simctl call: ${args.join(" ")}`);
            target.state = "Shutdown";
            return "";
        }
        throw Error(`Unexpected fake simctl call: ${args.join(" ")}`);
    }
    return { state, run, calls };
}

function createCalls(fake) {
    return fake.calls.filter(({ args }) => args[0] === "create");
}

test("inventory merges catalog and runtime iOS models and lists available devices and configured UDID", async t => {
    const idFile = await scratch(t);
    await writeFile(idFile, `${udid}\n`, { mode: 0o600 });
    const pro = { identifier: type, name: typeName };
    const mini = {
        identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini",
        name: "iPhone 13 mini",
    };
    const ipad = {
        identifier: "com.apple.CoreSimulator.SimDeviceType.iPad-Pro-11-inch",
        name: "iPad Pro 11-inch",
    };
    const appleTV = {
        identifier: "com.apple.CoreSimulator.SimDeviceType.Apple-TV-4K",
        name: "Apple TV 4K",
    };
    const older = runtime("17.0", { types: [pro, mini] });
    const newer = runtime("17.1", { types: [pro, ipad] });
    const tv = {
        ...runtime("99.0", { types: [appleTV] }),
        identifier: "com.apple.CoreSimulator.SimRuntime.tvOS-99-0",
        name: "tvOS 99.0",
    };
    const fake = harness({
        devices: [
            device({ runtimeIdentifier: newer.identifier }),
            device({
                udid: "123e4567-e89b-42d3-a456-426614174001",
                name: "Apple TV",
                deviceTypeIdentifier: appleTV.identifier,
                runtimeIdentifier: tv.identifier,
            }),
        ],
        runtimes: [older, newer, tv],
        deviceTypes: [
            { ...pro, productFamily: "iPhone", bundlePath: "/fake/iPhone.simdevicetype" },
            { ...appleTV, productFamily: "Apple TV" },
        ],
    });

    const inventory = await simulatorInventory({ idFile, run: fake.run });

    assert.equal(inventory.configured, udid.toUpperCase());
    assert.deepEqual(inventory.deviceTypes, [ipad, mini, pro]);
    assert.equal(inventory.devices.length, 1);
    assert.equal(inventory.devices[0].udid, udid);
    assert.equal(inventory.devices[0].name, deviceName);
    assert.equal(inventory.devices[0].deviceTypeIdentifier, type);
    assert.equal(inventory.devices[0].runtimeIdentifier, newer.identifier);
    assert.deepEqual(fake.calls.map(({ args }) => args), [
        ["list", "devices", "available", "--json"],
        ["list", "runtimes", "--json"],
        ["list", "devicetypes", "--json"],
    ]);
});

test("inventory exposes iPhone and iPad catalog models with no runtimes and excludes other families", async t => {
    const idFile = await scratch(t);
    const iphone = { identifier: type, name: typeName, productFamily: "iPhone", bundlePath: "/fake/iPhone" };
    const ipad = {
        identifier: "com.apple.CoreSimulator.SimDeviceType.iPad-Pro-11-inch",
        name: "iPad Pro 11-inch",
        productFamily: "iPad",
    };
    const ipod = {
        identifier: "com.apple.CoreSimulator.SimDeviceType.iPod-touch-7",
        name: "iPod touch",
        productFamily: "iPhone",
    };
    const fake = harness({
        deviceTypes: [
            iphone,
            { identifier: "com.apple.CoreSimulator.SimDeviceType.Apple-TV-4K", name: "Apple TV 4K", productFamily: "Apple TV" },
            { identifier: "com.apple.CoreSimulator.SimDeviceType.Apple-Watch-45mm", name: "Apple Watch", productFamily: "Apple Watch" },
            { identifier: "com.apple.CoreSimulator.SimDeviceType.Apple-Vision-Pro", name: "Apple Vision Pro", productFamily: "Apple Vision" },
            ipad,
            ipod,
        ],
    });

    const inventory = await simulatorInventory({ idFile, run: fake.run });

    assert.equal(inventory.configured, null);
    assert.deepEqual(inventory.devices, []);
    assert.deepEqual(inventory.deviceTypes, [
        { identifier: ipad.identifier, name: ipad.name },
        { identifier: iphone.identifier, name: iphone.name },
        { identifier: ipod.identifier, name: ipod.name },
    ]);
    assert.deepEqual(fake.calls.map(({ args }) => args), [
        ["list", "devices", "available", "--json"],
        ["list", "runtimes", "--json"],
        ["list", "devicetypes", "--json"],
    ]);
});

test("resolveSimulator accepts an explicitly selected non-mini model and UDID", async t => {
    const idFile = await scratch(t);
    const fake = harness({ devices: [device()], runtimes: [runtime("17.0")] });

    const resolved = await resolveSimulator({ udid: udid.toUpperCase(), idFile, run: fake.run });

    assert.equal(resolved.udid, udid);
    assert.equal(resolved.deviceTypeIdentifier, type);
    assert.equal(resolved.name, deviceName);
});

test("resolveSimulator normalizes an empty UDID to the saved default, never the first device", async t => {
    const idFile = await scratch(t);
    await writeFile(idFile, `${udid}\n`, { mode: 0o600 });
    const other = "123e4567-e89b-42d3-a456-426614174001";
    const fake = harness({
        devices: [device({ udid: other, name: "Other Simulator" }), device()],
        runtimes: [runtime("17.0")],
    });

    const resolved = await resolveSimulator({ udid: "", idFile, run: fake.run });

    assert.equal(resolved.udid, udid);
    assert.equal(resolved.name, deviceName);
});

test("resolveSimulator rejects missing and unknown IDs with setup guidance", async t => {
    const missingIdFile = await scratch(t);
    const missing = harness();
    await assert.rejects(resolveSimulator({ idFile: missingIdFile, run: missing.run }), error => {
        assert.match(error.message, /Open Device Lab and create or choose a Simulator/);
        assert.match(error.message, /Device emulation needs no iOS download/);
        return true;
    });

    const unknownIdFile = await scratch(t);
    await writeFile(unknownIdFile, `${udid}\n`, { mode: 0o600 });
    const unknown = harness();
    await assert.rejects(resolveSimulator({ idFile: unknownIdFile, run: unknown.run }), error => {
        assert.match(error.message, /configured Simulator is not installed or available/);
        assert.match(error.message, /Open Device Lab and create or choose a Simulator/);
        return true;
    });

    const explicitIdFile = await scratch(t);
    const explicit = harness();
    await assert.rejects(resolveSimulator({ udid, idFile: explicitIdFile, run: explicit.run }), error => {
        assert.match(error.message, /selected Simulator is not installed or available/);
        assert.match(error.message, /Open Device Lab and choose another UDID, or create a Simulator/);
        return true;
    });
});

test("selectSimulator validates availability and persists only the UDID with mode 0600", async t => {
    const idFile = await scratch(t);
    const fake = harness({ runtimes: [runtime("17.0")] });

    await assert.rejects(
        selectSimulator({ udid: "not-a-udid", idFile, run: fake.run }),
        /Invalid Simulator UDID/,
    );
    assert.equal(fake.calls.length, 0);
    await assert.rejects(selectSimulator({ udid, idFile, run: fake.run }), /not installed or available/);
    await assert.rejects(stat(idFile), { code: "ENOENT" });

    fake.state.devices.push(device());
    const selected = await selectSimulator({ udid: udid.toUpperCase(), idFile, run: fake.run });

    assert.equal(selected.udid, udid);
    assert.equal(await readFile(idFile, "utf8"), `${udid}\n`);
    assert.equal((await stat(idFile)).mode & 0o777, 0o600);
});

test("installSimulator uses the latest compatible runtime and is idempotent for the configured model", async t => {
    const idFile = await scratch(t);
    const otherType = {
        identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini",
        name: "iPhone 13 mini",
    };
    const latest = runtime("17.10");
    const fake = harness({
        runtimes: [
            runtime("17.9"),
            latest,
            runtime("17.11", { available: false }),
            runtime("18.0", { types: [otherType] }),
        ],
    });
    let downloads = 0;
    const updates = [];
    const options = {
        deviceType: type,
        download: false,
        idFile,
        run: fake.run,
        downloadRuntime: async () => { downloads += 1; },
        progress: update => updates.push(update),
    };

    const created = await installSimulator(options);

    assert.equal(created.created, true);
    assert.equal(created.udid, udid.toUpperCase());
    assert.equal(created.name, deviceName);
    assert.equal(created.state, "Shutdown");
    assert.equal(created.deviceTypeIdentifier, type);
    assert.equal(created.runtimeIdentifier, latest.identifier);
    assert.equal(created.runtimeName, latest.name);
    assert.equal(createCalls(fake).length, 1);
    assert.deepEqual(createCalls(fake)[0].args, ["create", deviceName, type, latest.identifier]);
    assert.equal(createCalls(fake)[0].options.timeout, 60000);
    assert.equal(await readFile(idFile, "utf8"), `${udid}\n`);
    assert.equal((await stat(idFile)).mode & 0o777, 0o600);

    const existing = await installSimulator(options);

    assert.equal(existing.created, false);
    assert.equal(existing.udid.toUpperCase(), udid.toUpperCase());
    assert.equal(existing.deviceTypeIdentifier, type);
    assert.equal(createCalls(fake).length, 1, "the configured model must not be duplicated");
    assert.equal(downloads, 0);
    assert.deepEqual(updates, [
        { phase: "checking" },
        { phase: "creating" },
        { phase: "ready", percent: 100 },
        { phase: "checking" },
        { phase: "ready", percent: 100 },
    ]);
});

test("installSimulator does not download a catalog model without approval and gives recovery guidance", async t => {
    const idFile = await scratch(t);
    const fake = harness({
        deviceTypes: [{ identifier: type, name: typeName, productFamily: "iPhone" }],
    });
    let downloads = 0;

    await assert.rejects(installSimulator({
        deviceType: type,
        download: false,
        idFile,
        run: fake.run,
        downloadRuntime: async () => { downloads += 1; },
    }), error => {
        assert.match(error.message, /No compatible iOS runtime is available/);
        assert.match(error.message, /Approve the iOS runtime download in Device Lab/);
        assert.match(error.message, /Device emulation needs no iOS download/);
        return true;
    });

    assert.equal(downloads, 0);
    assert.equal(createCalls(fake).length, 0);
    await assert.rejects(stat(idFile), { code: "ENOENT" });
});

test("installSimulator downloads once and rechecks runtimes before creating", async t => {
    const idFile = await scratch(t);
    const latest = runtime("17.1");
    const fake = harness({ runtimes: [runtime("17.0", { available: false })] });
    const controller = new AbortController();
    const events = [];
    const updates = [];
    const progress = update => updates.push(update);
    let runtimeLists = 0;
    let downloads = 0;
    const run = async (args, options) => {
        if (args[0] === "list" && args[1] === "runtimes") {
            runtimeLists += 1;
            events.push(`runtimes:${runtimeLists}`);
        }
        if (args[0] === "create") events.push("create");
        return fake.run(args, options);
    };

    const created = await installSimulator({
        deviceType: type,
        download: true,
        idFile,
        run,
        signal: controller.signal,
        progress,
        downloadRuntime: async options => {
            downloads += 1;
            events.push("download");
            assert.deepEqual(options, { signal: controller.signal, progress });
            fake.state.runtimes = [latest];
        },
    });

    assert.equal(created.created, true);
    assert.equal(created.runtimeIdentifier, latest.identifier);
    assert.equal(downloads, 1);
    assert.equal(runtimeLists, 2);
    assert.deepEqual(events, ["runtimes:1", "download", "runtimes:2", "create"]);
    assert.deepEqual(updates, [
        { phase: "checking" },
        { phase: "downloading" },
        { phase: "checking" },
        { phase: "creating" },
        { phase: "ready", percent: 100 },
    ]);
    assert.deepEqual(createCalls(fake)[0].args, ["create", deviceName, type, latest.identifier]);
});

test("installSimulator refreshes a catalog model with zero runtimes after one approved download", async t => {
    const idFile = await scratch(t);
    const latest = runtime("17.2");
    const fake = harness({
        deviceTypes: [{ identifier: type, name: typeName, productFamily: "iPhone" }],
    });
    const events = [];
    let downloads = 0;
    const run = async (args, options) => {
        if (args[0] === "list" && args[1] === "runtimes") {
            events.push(`runtimes:${fake.state.runtimes.length}`);
        }
        if (args[0] === "create") events.push("create");
        return fake.run(args, options);
    };

    const created = await installSimulator({
        deviceType: type,
        download: true,
        idFile,
        run,
        downloadRuntime: async () => {
            downloads += 1;
            events.push("download");
            fake.state.runtimes = [latest];
        },
    });

    assert.equal(created.created, true);
    assert.equal(created.deviceTypeIdentifier, type);
    assert.equal(created.runtimeIdentifier, latest.identifier);
    assert.equal(created.runtimeName, latest.name);
    assert.equal(downloads, 1);
    assert.equal(fake.calls.filter(({ args }) => args[0] === "list" && args[1] === "devicetypes").length, 2);
    assert.deepEqual(events, ["runtimes:0", "download", "runtimes:1", "create"]);
    assert.equal(createCalls(fake).length, 1);
    assert.deepEqual(createCalls(fake)[0].args, ["create", deviceName, type, latest.identifier]);
    assert.equal(await readFile(idFile, "utf8"), `${udid}\n`);
});

test("installSimulator reuses an existing Device Lab device of the requested model", async t => {
    const idFile = await scratch(t);
    const fake = harness({ devices: [device()], runtimes: [runtime("17.0")] });
    const updates = [];
    let downloads = 0;

    const existing = await installSimulator({
        deviceType: type,
        idFile,
        run: fake.run,
        downloadRuntime: async () => { downloads += 1; },
        progress: update => updates.push(update),
    });

    assert.equal(existing.created, false);
    assert.equal(existing.udid, udid);
    assert.equal(existing.name, deviceName);
    assert.equal(existing.deviceTypeIdentifier, type);
    assert.equal(createCalls(fake).length, 0, "an existing Device Lab device must not be duplicated");
    assert.equal(downloads, 0);
    assert.equal(await readFile(idFile, "utf8"), `${udid}\n`);
    assert.deepEqual(updates, [
        { phase: "checking" },
        { phase: "ready", percent: 100 },
    ]);
});

test("installSimulator streams runtime download output through progress", async t => {
    const idFile = await scratch(t);
    const latest = runtime("17.1");
    const fake = harness({ runtimes: [runtime("17.0", { available: false })] });
    const updates = [];
    const calls = [];
    const originalExecFile = childProcess.execFile;
    childProcess.execFile = (file, args, options, callback) => {
        calls.push({ file, args, options });
        const child = { stdout: new EventEmitter(), stderr: new EventEmitter() };
        setImmediate(() => {
            fake.state.runtimes = [latest];
            child.stdout.emit("data", "Down");
            child.stdout.emit("data", "loading 12.5%\rInstalling 100%\n");
            child.stderr.emit("data", "Preparing");
            callback(null, "", "");
        });
        return child;
    };
    syncBuiltinESMExports();
    t.after(() => {
        childProcess.execFile = originalExecFile;
        syncBuiltinESMExports();
    });

    const created = await installSimulator({
        deviceType: type,
        download: true,
        idFile,
        run: fake.run,
        progress: update => updates.push(update),
    });

    assert.equal(created.created, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, "/usr/bin/xcodebuild");
    assert.deepEqual(calls[0].args, ["-downloadPlatform", "iOS"]);
    assert.equal(calls[0].options.timeout, 30 * 60 * 1000);
    assert.equal(calls[0].options.maxBuffer, 32 * 1024 * 1024);
    assert.deepEqual(updates, [
        { phase: "checking" },
        { phase: "downloading" },
        { phase: "downloading", detail: "Downloading 12.5%", percent: 12.5 },
        { phase: "downloading", detail: "Installing 100%", percent: 100 },
        { phase: "downloading", detail: "Preparing" },
        { phase: "checking" },
        { phase: "creating" },
        { phase: "ready", percent: 100 },
    ]);
});

test("shutdownSimulator only stops a booted Device Lab device", async t => {
    const idFile = await scratch(t);
    await writeFile(idFile, `${udid}\n`, { mode: 0o600 });
    const ours = harness({ devices: [device({ state: "Booted" })] });
    assert.equal(await shutdownSimulator({ idFile, run: ours.run }), udid);
    assert.deepEqual(ours.calls.filter(({ args }) => args[0] === "shutdown").map(({ args }) => args), [["shutdown", udid]]);

    const running = harness({ devices: [device({ state: "Booted", name: "iPhone 15 Pro" })] });
    assert.equal(await shutdownSimulator({ idFile, run: running.run }), null);
    assert.equal(running.calls.some(({ args }) => args[0] === "shutdown"), false, "a user device is not ours to stop");

    const cold = harness({ devices: [device({ state: "Shutdown" })] });
    assert.equal(await shutdownSimulator({ idFile, run: cold.run }), null);
    assert.equal(cold.calls.some(({ args }) => args[0] === "shutdown"), false);
});
