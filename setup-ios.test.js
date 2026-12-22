import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { setup } from "./setup-ios.js";

const type = "com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro";
const name = "Device Lab — iPhone 16 Pro";
const udid = "123e4567-e89b-42d3-a456-426614174000";

async function scratch(t) {
    const directory = await mkdtemp(join(tmpdir(), "device-lab-setup-ios-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return pathToFileURL(join(directory, ".simulator-id"));
}

function logger(messages) {
    return { log: message => messages.push(message), error: message => messages.push(message) };
}

function runtime(available = true) {
    return {
        isAvailable: available,
        identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-3",
        name: "iOS 27.3",
        version: "27.3",
        supportedDeviceTypes: [{ identifier: type, name: "iPhone 16 Pro" }],
    };
}

test("missing optional runtime gives recovery guidance without creating files", async t => {
    const target = await scratch(t);
    const messages = [];
    const calls = [];
    const ok = await setup({
        idFile: target,
        deviceType: type,
        log: logger(messages),
        run: async args => {
            calls.push(args);
            if (args[1] === "devices") return JSON.stringify({ devices: {} });
            if (args[1] === "devicetypes") return JSON.stringify({ devicetypes: [] });
            return JSON.stringify({ runtimes: [runtime(false)] });
        },
    });
    assert.equal(ok, false);
    assert.deepEqual(calls, [
        ["list", "devices", "available", "--json"],
        ["list", "runtimes", "--json"],
        ["list", "devicetypes", "--json"],
    ]);
    assert.match(messages[0], /Approve the iOS runtime download/);
    assert.match(messages[0], /Device emulation needs no iOS download/);
    await assert.rejects(stat(target), { code: "ENOENT" });
});

test("available runtime creates the selected model and records its UDID", async t => {
    const target = await scratch(t);
    const messages = [];
    const calls = [];
    let created = false;
    const options = {
        idFile: target,
        deviceType: type,
        log: logger(messages),
        run: async args => {
            calls.push(args);
            if (args[1] === "devices") return JSON.stringify({ devices: created ? {
                [runtime().identifier]: [{ udid, name, state: "Shutdown", deviceTypeIdentifier: type }],
            } : {} });
            if (args[1] === "runtimes") return JSON.stringify({ runtimes: [runtime()] });
            if (args[1] === "devicetypes") return JSON.stringify({ devicetypes: [] });
            created = true;
            return udid;
        },
    };
    assert.equal(await setup(options), true);
    assert.deepEqual(calls, [
        ["list", "devices", "available", "--json"],
        ["list", "runtimes", "--json"],
        ["list", "devicetypes", "--json"],
        ["create", name, type, runtime().identifier],
    ]);
    assert.equal(await readFile(target, "utf8"), `${udid}\n`);
    assert.equal((await stat(target)).mode & 0o777, 0o600);
    assert.match(messages[0], /Created Device Lab — iPhone 16 Pro on iOS 27.3/);

    assert.equal(await setup(options), true);
    assert.equal(calls.filter(args => args[0] === "create").length, 1, "an existing configuration should not create a duplicate");
    assert.match(messages[1], /Using Device Lab — iPhone 16 Pro/);
});
