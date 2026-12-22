import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { leaseSimulator } from "./ios.js";

const here = dirname(fileURLToPath(import.meta.url));
const idFile = process.env.DEVICE_LAB_SIMULATOR_ID_FILE || new URL(".simulator-id", import.meta.url);
const maximum = 32 * 1024 * 1024;
const name = "Device Lab — iPhone 13 mini";
const type = "com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini";
const fixture = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
    <title>Device Lab Safari interruption fixture</title><script src="/slow.js"></script>`;
let udid;
let initialState;

function redact(value) {
    const text = String(value);
    return udid ? text.replace(new RegExp(udid, "gi"), "<redacted>") : text;
}

function run(file, args, { timeout, label }) {
    return new Promise((resolve, reject) => {
        execFile(file, args, { timeout, maxBuffer: maximum, encoding: "utf8" }, (error, stdout, stderr) => {
            if (!error) return resolve(stdout);
            const detail = String(stderr).trim().split("\n")[0] || error.message;
            const reason = error.killed ? `${label} timed out after ${timeout} ms.` : `${label} failed: ${detail}`;
            reject(Error(redact(reason)));
        });
    });
}

const simctl = (args, options) => run("/usr/bin/xcrun", ["simctl", ...args], {
    ...options,
    label: `simctl ${args[0]}`,
});

async function listing() {
    const output = await simctl(["list", "devices", "available", "--json"], { timeout: 20000 });
    return Object.values(JSON.parse(output).devices).flat();
}

const findDevice = devices => devices.find(item => item.udid === udid.toUpperCase());

async function currentDevice() {
    const device = findDevice(await listing());
    if (!device) throw Error("The configured Simulator is not installed or available.");
    return device;
}

async function prepareDevice() {
    const configured = (await readFile(idFile, "utf8")).trim();
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(configured))
        throw Error("Invalid UDID in the simulator ID file.");
    udid = configured;
    const device = await currentDevice();
    if (device.name !== name || device.deviceTypeIdentifier !== type)
        throw Error(`The configured Simulator must be exactly "${name}" (${type}).`);
    udid = device.udid;
    initialState = device.state;
}

function driverDetail(run) {
    const output = [run.output.stderr, run.output.stdout].filter(Boolean).join("\n").trim();
    return output ? `\n${redact(output.slice(-4096))}` : "";
}

function exitDetail(result) {
    if (result.error) return result.error.message;
    return `code ${result.code}, signal ${result.signal}`;
}

function startDriver(url) {
    const child = spawn(process.execPath, [join(here, "drive.js"), url, "--mode", "ios"], {
        cwd: here,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
    });
    const output = { stdout: "", stderr: "" };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => {
        output.stdout = (output.stdout + chunk).slice(-8192);
    });
    child.stderr.on("data", chunk => {
        output.stderr = (output.stderr + chunk).slice(-8192);
    });
    const exited = new Promise(resolve => {
        child.once("error", error => resolve({ error }));
        child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    return { child, exited, output };
}

async function waitForSlowRequest(run, requested) {
    let timer;
    const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(Error(
            `Safari did not request /slow.js within 120 seconds.${driverDetail(run)}`,
        )), 120000);
    });
    try {
        const outcome = await Promise.race([
            requested.then(() => ({ requested: true })),
            run.exited.then(exit => ({ exit })),
            timeout,
        ]);
        if (outcome.exit)
            throw Error(`drive.js exited before requesting /slow.js (${exitDetail(outcome.exit)}).${driverDetail(run)}`);
    } finally {
        clearTimeout(timer);
    }
}

async function waitForExit(run, timeoutMs) {
    let timer;
    const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(Error(
            `drive.js did not exit within ${timeoutMs} ms after SIGINT.${driverDetail(run)}`,
        )), timeoutMs);
    });
    try {
        return await Promise.race([run.exited, timeout]);
    } finally {
        clearTimeout(timer);
    }
}

function groupExists(child) {
    if (!Number.isInteger(child?.pid) || child.pid <= 0) return false;
    try {
        process.kill(-child.pid, 0);
        return true;
    } catch (error) {
        if (error.code === "ESRCH") return false;
        throw error;
    }
}

function killGroup(child) {
    if (!Number.isInteger(child?.pid) || child.pid <= 0) return;
    // detached:true makes the driver PID the process-group ID shared by its companion.
    try {
        process.kill(-child.pid, "SIGKILL");
    } catch (error) {
        if (error.code !== "ESRCH") throw error;
    }
}

async function closePage(page) {
    if (!page.listening) return;
    const closed = new Promise((resolve, reject) => {
        page.close(error => error ? reject(error) : resolve());
    });
    page.closeAllConnections();
    await closed;
}

async function cleanDevice() {
    if (!udid || initialState === undefined || initialState === "Booted") return;
    const release = await leaseSimulator();
    try {
        const device = await currentDevice();
        if (device.state === "Booted")
            await simctl(["shutdown", udid], { timeout: 60000 });
    } finally {
        await release();
    }
}

async function main() {
    await prepareDevice();
    let notifySlow;
    let slowRequestedAt;
    const requested = new Promise(resolve => {
        notifySlow = resolve;
    });
    const page = createServer((request, response) => {
        response.setHeader("Cache-Control", "no-store");
        const path = new URL(request.url, "http://127.0.0.1").pathname;
        if (path === "/slow.js") {
            slowRequestedAt ??= Date.now();
            notifySlow();
            response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
            response.flushHeaders();
            const timer = setTimeout(() => response.end(), 120000);
            response.on("close", () => clearTimeout(timer));
            return;
        }
        if (path === "/" && request.headers.accept?.toLowerCase().includes("text/html")) {
            response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            response.end(fixture);
            return;
        }
        if (path === "/favicon.ico") {
            response.writeHead(204);
            response.end();
            return;
        }
        response.writeHead(404);
        response.end();
    });
    let run;
    let release;
    let failure;
    let success;
    const cleanupFailures = [];
    try {
        page.listen(0, "127.0.0.1");
        await once(page, "listening");
        const url = `http://127.0.0.1:${page.address().port}/`;
        const driverStarted = Date.now();
        run = startDriver(url);
        await waitForSlowRequest(run, requested);
        const startupMs = Date.now() - driverStarted;
        assert.ok(slowRequestedAt, "The fixture did not record the /slow.js request.");

        const started = Date.now();
        if (!run.child.kill("SIGINT"))
            throw Error(`Could not send SIGINT to drive.js.${driverDetail(run)}`);
        const result = await waitForExit(run, 20000);
        const interruptionMs = Date.now() - started;
        if (result.error) throw Error(`drive.js failed: ${result.error.message}`);
        assert.ok(interruptionMs <= 20000, `SIGINT cleanup took ${interruptionMs} ms, over 20000 ms.`);
        assert.equal(result.signal, null, `drive.js exited on ${result.signal}, not with code 130.`);
        assert.equal(result.code, 130, `drive.js exit code was ${result.code}, expected 130.${driverDetail(run)}`);

        release = await leaseSimulator();
        const device = await currentDevice();
        assert.equal(device.state, initialState,
            `Simulator state was ${device.state} after interruption, expected ${initialState}.`);
        await release();
        release = undefined;
        assert.equal(groupExists(run.child), false, "Device Lab companion is still running after driver exit.");
        success = `Real Safari SIGINT cleanup passed: startup ${startupMs} ms, interruption ${interruptionMs} ms, exit ${result.code}, state ${device.state}, lease released.`;
    } catch (error) {
        failure = error;
    } finally {
        try {
            await closePage(page);
        } catch (error) {
            cleanupFailures.push(error);
        }
        if (failure || cleanupFailures.length) {
            try {
                killGroup(run?.child);
            } catch (error) {
                cleanupFailures.push(error);
            }
        }
        try {
            await release?.();
        } catch (error) {
            cleanupFailures.push(error);
        }
        try {
            await cleanDevice();
        } catch (error) {
            cleanupFailures.push(error);
        }
    }
    const errors = [...(failure ? [failure] : []), ...cleanupFailures];
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1)
        throw new AggregateError(errors, errors.map(error => redact(error?.message ?? error)).join("; "));
    console.log(success);
    return 0;
}

try {
    process.exitCode = await main();
} catch (error) {
    process.stderr.write(`${redact(error?.message ?? error)}\n`);
    process.exitCode = Number.isInteger(error?.exitCode) ? error.exitCode : 1;
}
