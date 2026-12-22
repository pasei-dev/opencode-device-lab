import assert from "node:assert/strict";
import test from "node:test";
import {
    cancelSimulatorInstall,
    simulatorInstall,
    startSimulatorInstall,
    stopSimulatorInstalls,
    waitForSimulatorInstall,
} from "./jobs.js";
import { progressStream } from "./progress.js";

const udid = "123e4567-e89b-42d3-a456-426614174000";
const type = "com.apple.CoreSimulator.SimDeviceType.iPhone-15-Pro";
const device = { udid, name: "Device Lab — iPhone 15 Pro", state: "Shutdown" };

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

async function within(promise, label) {
    let timer;
    const expired = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(`${label} timed out.`)), 1000);
    });
    try {
        return await Promise.race([promise, expired]);
    } finally {
        clearTimeout(timer);
    }
}

test("start returns a running job and wait resolves its device", async t => {
    t.after(() => stopSimulatorInstalls());
    const pending = deferred();
    let input;
    const job = startSimulatorInstall({
        deviceType: type,
        install: options => {
            input = options;
            return pending.promise;
        },
    });

    assert.equal(job.state, "running");
    assert.match(job.id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(Object.keys(job).sort(), ["id", "progress", "state"]);
    assert.deepEqual(job.progress, { phase: "starting" });
    assert.equal(input.deviceType, type);
    assert.ok(input.signal instanceof AbortSignal);
    assert.equal(input.signal.aborted, false);
    assert.equal(typeof input.progress, "function");
    assert.equal("install" in input, false);

    const waiting = within(waitForSimulatorInstall(job.id, { interval: 1 }), "ready wait");
    pending.resolve(device);

    assert.deepEqual(await waiting, device);
    assert.deepEqual(simulatorInstall(job.id), {
        id: job.id, state: "ready", progress: { phase: "ready", percent: 100 }, device,
    });
});

test("wait propagates fake install errors", async t => {
    t.after(() => stopSimulatorInstalls());
    const pending = deferred();
    const job = startSimulatorInstall({ install: () => pending.promise });
    const waiting = within(waitForSimulatorInstall(job.id, { interval: 1 }), "error wait");
    const rejection = assert.rejects(waiting, /fake install failed/);

    pending.reject(Error("fake install failed"));

    await rejection;
    assert.deepEqual(simulatorInstall(job.id), {
        id: job.id,
        state: "error",
        progress: { phase: "error", detail: "fake install failed" },
        error: "fake install failed",
    });
});

test("cancel aborts a running fake install", async t => {
    t.after(() => stopSimulatorInstalls());
    let installSignal;
    let aborts = 0;
    const job = startSimulatorInstall({
        install: ({ signal }) => {
            installSignal = signal;
            return new Promise((resolve, reject) => {
                signal.addEventListener("abort", () => {
                    aborts += 1;
                    reject(signal.reason);
                }, { once: true });
            });
        },
    });
    const waiting = within(waitForSimulatorInstall(job.id, { interval: 1 }), "cancel wait");
    const rejection = assert.rejects(waiting, /Simulator installation cancelled/);

    const cancelled = cancelSimulatorInstall(job.id);

    assert.equal(cancelled.id, job.id);
    assert.equal(installSignal.aborted, true);
    assert.equal(aborts, 1);
    await rejection;
    const settled = simulatorInstall(job.id);
    assert.equal(settled.state, "error");
    assert.match(settled.error, /Simulator installation cancelled/);
});

test("aborting wait cancels the running fake install", async t => {
    t.after(() => stopSimulatorInstalls());
    const controller = new AbortController();
    let installSignal;
    const job = startSimulatorInstall({
        install: ({ signal }) => {
            installSignal = signal;
            return new Promise((resolve, reject) => {
                signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
        },
    });
    const waiting = within(waitForSimulatorInstall(job.id, {
        interval: 1,
        signal: controller.signal,
    }), "abort wait");
    const rejection = assert.rejects(waiting, /wait cancelled/);

    controller.abort(Error("wait cancelled"));

    await rejection;
    assert.equal(installSignal.aborted, true);
});

test("running jobs outlive result retention and settled jobs expire afterwards", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = deferred();
    const job = startSimulatorInstall({ install: () => pending.promise });

    t.mock.timers.tick(10 * 60 * 1000);
    assert.equal(simulatorInstall(job.id).state, "running");

    pending.resolve(device);
    await Promise.resolve();
    assert.equal(simulatorInstall(job.id).state, "ready");
    t.mock.timers.tick(10 * 60 * 1000 - 1);
    assert.equal(simulatorInstall(job.id).state, "ready");
    t.mock.timers.tick(1);
    assert.throws(() => simulatorInstall(job.id), /Simulator installation job not found/);
});

test("stop aborts and waits for running installs", async () => {
    const pending = deferred();
    let installSignal;
    const job = startSimulatorInstall({
        install: ({ signal }) => {
            installSignal = signal;
            return pending.promise;
        },
    });
    let stopped = false;
    const stopping = stopSimulatorInstalls().then(() => { stopped = true; });
    assert.equal(installSignal.aborted, true);
    await Promise.resolve();
    assert.equal(stopped, false);
    pending.reject(installSignal.reason);
    await stopping;
    assert.equal(stopped, true);
    assert.equal(simulatorInstall(job.id).state, "error");
});

test("unknown job IDs reject", async () => {
    await assert.rejects(
        waitForSimulatorInstall(udid, { interval: 1 }),
        /Simulator installation job not found/,
    );
    for (const operation of [() => simulatorInstall(udid), () => cancelSimulatorInstall(udid)]) {
        assert.throws(operation, error => {
            assert.equal(error.deviceLabCode, "job-not-found");
            assert.match(error.message, /Simulator installation job not found/);
            return true;
        });
    }
});

test("installer progress is visible in job views and ready is complete", async t => {
    t.after(() => stopSimulatorInstalls());
    const pending = deferred();
    let report;
    const job = startSimulatorInstall({
        install: options => {
            report = options.progress;
            return pending.promise;
        },
    });

    report({ phase: "downloading", percent: 42, detail: "42%" });
    assert.deepEqual(simulatorInstall(job.id).progress, {
        phase: "downloading", percent: 42, detail: "42%",
    });
    pending.resolve(device);
    await Promise.resolve();
    assert.deepEqual(simulatorInstall(job.id).progress, { phase: "ready", percent: 100 });
});

test("progress streams parse partial lines, carriage returns, and percentages", () => {
    const updates = [];
    const stream = progressStream(update => updates.push(update));
    stream.push("Down");
    stream.push("loading 12.5%\rInstalling 100%\nPreparing");
    stream.end();

    assert.deepEqual(updates, [
        { phase: "downloading", detail: "Downloading 12.5%", percent: 12.5 },
        { phase: "downloading", detail: "Installing 100%", percent: 100 },
        { phase: "downloading", detail: "Preparing" },
    ]);
});
