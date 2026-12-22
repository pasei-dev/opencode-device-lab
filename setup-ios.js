import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const idFile = process.env.DEVICE_LAB_SIMULATOR_ID_FILE || new URL(".simulator-id", import.meta.url);
const type = "com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini";
const name = "Device Lab — iPhone 13 mini";
function simctl(...args) {
    return execFileSync("/usr/bin/xcrun", ["simctl", ...args], { encoding: "utf8" }).trim();
}

export function setup({ run = simctl, idFile: target = idFile, log = console } = {}) {
    if (existsSync(target)) {
        log.log("Device Lab already has a simulator configured. Run npm run verify:ios.");
        return true;
    }
    const { runtimes } = JSON.parse(run("list", "runtimes", "--json"));
    const runtime = runtimes.filter(item => item.isAvailable && item.identifier.includes(".iOS-")
        && item.supportedDeviceTypes?.some(device => device.identifier === type))
        .sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }))[0];
    if (!runtime) {
        log.error("Apple Simulator is optional and no compatible iOS runtime is available. Device emulation needs no iOS download. Install a runtime in Xcode → Settings → Components or run npm run download:ios, then rerun npm run setup:ios.");
        return false;
    }
    const id = run("create", name, type, runtime.identifier);
    writeFileSync(target, id + "\n", { flag: "wx", mode: 0o600 });
    log.log(`Created ${name} on ${runtime.name}.`);
    return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        if (!setup()) process.exitCode = 1;
    } catch (error) {
        const detail = String(error.stderr || error.message).trim().split("\n")[0];
        console.error(`Apple Simulator setup failed: ${detail}`);
        process.exitCode = 1;
    }
}
