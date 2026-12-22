import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { setup } from "./setup-ios.js";

const type = "com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini";
const name = "Device Lab — iPhone 13 mini";
const udid = "123e4567-e89b-42d3-a456-426614174000";

async function scratch(t) {
    const directory = await mkdtemp(join(tmpdir(), "device-lab-setup-ios-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return pathToFileURL(join(directory, ".simulator-id"));
}

function logger(messages) {
    return { log: message => messages.push(message), error: message => messages.push(message) };
}

test("missing optional runtime gives recovery guidance without creating files", async t => {
    const target = await scratch(t);
    const messages = [];
    const calls = [];
    const ok = setup({
        idFile: target,
        log: logger(messages),
        run: (...args) => {
            calls.push(args);
            return JSON.stringify({ runtimes: [{ isAvailable: false }] });
        },
    });
    assert.equal(ok, false);
    assert.deepEqual(calls, [["list", "runtimes", "--json"]]);
    assert.match(messages[0], /Apple Simulator is optional/);
    assert.match(messages[0], /Device emulation needs no iOS download/);
    assert.match(messages[0], /npm run setup:ios/);
    await assert.rejects(stat(target), { code: "ENOENT" });
});

test("available runtime creates only the dedicated simulator and records its UDID", async t => {
    const target = await scratch(t);
    const messages = [];
    const calls = [];
    const runtime = {
        isAvailable: true,
        identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-3",
        name: "iOS 27.3",
        version: "27.3",
        supportedDeviceTypes: [{ identifier: type }],
    };
    const options = {
        idFile: target,
        log: logger(messages),
        run: (...args) => {
            calls.push(args);
            if (args[0] === "list") return JSON.stringify({ runtimes: [runtime] });
            return udid;
        },
    };
    assert.equal(setup(options), true);
    assert.deepEqual(calls, [
        ["list", "runtimes", "--json"],
        ["create", name, type, runtime.identifier],
    ]);
    assert.equal(await readFile(target, "utf8"), `${udid}\n`);
    assert.equal((await stat(target)).mode & 0o777, 0o600);
    assert.match(messages[0], /Created Device Lab — iPhone 13 mini on iOS 27.3/);

    assert.equal(setup(options), true);
    assert.equal(calls.length, 2, "an existing configuration should not create a duplicate");
    assert.match(messages[1], /already has a simulator configured/);
});
