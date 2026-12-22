import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import {
    browserInstall,
    browserStatus,
    cancelBrowserInstall,
    downloadBrowser,
    playwrightCli,
    startBrowserInstall,
    stopBrowserInstalls,
    waitForBrowserInstall,
} from "./browser.js";

const execute = promisify(execFile);

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

async function waitForJob(id, predicate) {
    const deadline = Date.now() + 5000;
    for (;;) {
        const job = browserInstall(id);
        if (predicate(job)) return job;
        if (job.state === "error") throw Error(job.error);
        if (Date.now() >= deadline) throw Error(`Timed out waiting for browser job: ${JSON.stringify(job)}`);
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

test("Playwright CLI resolution supports hoisted dependencies", () => {
    const cli = playwrightCli(id => {
        assert.equal(id, "playwright/package.json");
        return "/hoisted/node_modules/playwright/package.json";
    });
    assert.equal(cli, "/hoisted/node_modules/playwright/cli.js");
});

test("default Playwright CLI resolver points to an existing CLI", async () => {
    assert.equal((await stat(playwrightCli())).isFile(), true);
});

test("host and companion resolve the same package-local headless shell", async () => {
    const module = new URL("./browser.js", import.meta.url).href;
    const source = `import { headlessShell } from ${JSON.stringify(module)}; console.log(headlessShell());`;
    const env = { ...process.env };
    delete env.PLAYWRIGHT_BROWSERS_PATH;
    delete env.DEVICE_LAB_CHROMIUM_EXECUTABLE;
    const host = await execute(process.execPath, ["--input-type=module", "--eval", source], { env });
    const companion = await execute(process.execPath, ["--input-type=module", "--eval", source], {
        env: { ...env, PLAYWRIGHT_BROWSERS_PATH: "0" },
    });
    assert.equal(host.stdout, companion.stdout);
    assert.match(host.stdout, /\.local-browsers/);
});

test("browser status checks the headless shell without launching or downloading", async () => {
    const paths = [];
    const missing = await browserStatus({
        executable: () => "/scratch/missing-chromium",
        check: async path => {
            paths.push(path);
            throw Object.assign(Error("missing"), { code: "ENOENT" });
        },
    });
    assert.deepEqual(missing, { installed: false });
    const installed = await browserStatus({
        executable: () => "/scratch/chromium",
        check: async path => { paths.push(path); },
    });
    assert.deepEqual(installed, { installed: true });
    assert.deepEqual(paths, ["/scratch/missing-chromium", "/scratch/chromium"]);
});

test("browser installation requires explicit approval before status or process calls", async () => {
    let calls = 0;
    const options = {
        status: async () => { calls++; return { installed: false }; },
        resolveCli: () => { calls++; return "/unused/playwright/cli.js"; },
        run: async () => { calls++; },
        progress: () => { calls++; },
    };
    await assert.rejects(downloadBrowser(options), /Explicit Chromium download approval/);
    assert.throws(() => startBrowserInstall({ download: false }), /Explicit Chromium download approval/);
    assert.throws(() => startBrowserInstall({}), /Explicit Chromium download approval/);
    assert.equal(calls, 0);
});

test("approved installation uses package Node and verifies the headless shell afterwards", async () => {
    const controller = new AbortController();
    const calls = [];
    const updates = [];
    const progress = update => updates.push(update);
    let checks = 0;
    const result = await downloadBrowser({
        download: true,
        progress,
        signal: controller.signal,
        root: "/package",
        node: "/node",
        resolveCli: () => "/package/playwright-cli.js",
        checkCli: async path => { assert.equal(path, "/package/playwright-cli.js"); },
        status: async () => ({ installed: ++checks > 1 }),
        run: async (file, args, options) => { calls.push({ file, args, options }); },
    });
    assert.deepEqual(result, { installed: true });
    assert.equal(checks, 2);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, "/node");
    assert.deepEqual(calls[0].args, ["/package/playwright-cli.js", "install", "--only-shell", "chromium"]);
    assert.equal(calls[0].options.cwd, "/package");
    assert.equal(calls[0].options.env.PLAYWRIGHT_BROWSERS_PATH, "0");
    assert.equal(calls[0].options.signal, controller.signal);
    assert.equal(calls[0].options.progress, progress);
    assert.equal(calls[0].options.phase, "downloading");
    assert.equal(calls[0].options.timeout, 30 * 60 * 1000);
    assert.deepEqual(updates, [
        { phase: "checking" },
        { phase: "downloading" },
        { phase: "verifying" },
        { phase: "ready", percent: 100 },
    ]);
});

test("a missing Playwright CLI rejects before the installer runs", async () => {
    const calls = [];
    await assert.rejects(downloadBrowser({
        download: true,
        cli: "/missing/playwright/cli.js",
        status: async () => { calls.push("status"); return { installed: false }; },
        checkCli: async path => {
            calls.push(`check:${path}`);
            throw Object.assign(Error("missing CLI"), { code: "ENOENT" });
        },
        run: async () => { calls.push("run"); },
    }), /missing CLI/);
    assert.deepEqual(calls, ["status", "check:/missing/playwright/cli.js"]);
});

test("an existing headless shell does not invoke the installer", async () => {
    const updates = [];
    let runs = 0;
    const result = await downloadBrowser({
        download: true,
        progress: update => updates.push(update),
        status: async () => ({ installed: true }),
        resolveCli: () => { throw Error("CLI resolution must follow the installed-status check"); },
        checkCli: async () => { throw Error("CLI check must follow the installed-status check"); },
        run: async () => { runs++; },
    });
    assert.deepEqual(result, { installed: true, already: true });
    assert.equal(runs, 0);
    assert.deepEqual(updates, [{ phase: "checking" }, { phase: "ready", percent: 100 }]);
});

test("browser jobs expose their installed result through the polling contract", async t => {
    t.after(() => stopBrowserInstalls());
    const pending = deferred();
    const job = startBrowserInstall({ download: true, install: () => pending.promise });
    assert.deepEqual(job, { id: job.id, state: "running", progress: { phase: "starting" } });
    const waiting = waitForBrowserInstall(job.id, { interval: 1 });
    pending.resolve({ installed: true });
    assert.deepEqual(await waiting, { installed: true });
    assert.deepEqual(browserInstall(job.id), {
        id: job.id,
        state: "ready",
        progress: { phase: "ready", percent: 100 },
        browser: { installed: true },
    });
});

test("browser jobs stream fake installer output through progress views", { timeout: 10000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), "device-lab-browser-test-"));
    const cli = join(directory, "installer.cjs");
    const stdoutRelease = join(directory, "stdout-release");
    const stderrStart = join(directory, "stderr-start");
    const stderrRelease = join(directory, "stderr-release");
    t.after(async () => {
        await Promise.all([stdoutRelease, stderrStart, stderrRelease].map(path => writeFile(path, ""))).catch(() => {});
        await stopBrowserInstalls();
        await rm(directory, { recursive: true, force: true });
    });
    await writeFile(cli, String.raw`
const { existsSync } = require("node:fs");
const waitFor = (path, done) => {
    const timer = setInterval(() => {
        if (!existsSync(path)) return;
        clearInterval(timer);
        done();
    }, 5);
};
process.stdout.write("Down");
setTimeout(() => {
    process.stdout.write("loading 12.5%\rTail");
    waitFor(${JSON.stringify(stdoutRelease)}, () => {
        process.stdout.write(" done\n");
        waitFor(${JSON.stringify(stderrStart)}, () => {
            process.stderr.write("Preparing 40%\nLast");
            waitFor(${JSON.stringify(stderrRelease)}, () => {
                process.stderr.write(" line");
            });
        });
    });
}, 20);
`);
    const updates = [];
    let checks = 0;
    const job = startBrowserInstall({
        download: true,
        install: options => downloadBrowser({
            ...options,
            cli,
            root: directory,
            node: process.execPath,
            checkCli: async () => {},
            status: async () => ({ installed: ++checks > 1 }),
            progress: update => {
                updates.push(update);
                options.progress(update);
            },
        }),
    });

    const downloading = await waitForJob(job.id, view => view.progress.percent === 12.5);
    assert.equal(downloading.state, "running");
    assert.deepEqual(downloading.progress, {
        phase: "downloading", detail: "Downloading 12.5%", percent: 12.5,
    });
    await writeFile(stdoutRelease, "");
    await waitForJob(job.id, view => view.progress.detail === "Tail done");
    await writeFile(stderrStart, "");
    const stderrUpdate = await waitForJob(job.id, view => view.progress.percent === 40);
    assert.deepEqual(stderrUpdate.progress, {
        phase: "downloading", detail: "Preparing 40%", percent: 40,
    });
    await writeFile(stderrRelease, "");

    assert.deepEqual(await waitForBrowserInstall(job.id, { interval: 1 }), { installed: true });
    assert.equal(checks, 2);
    assert.deepEqual(browserInstall(job.id), {
        id: job.id,
        state: "ready",
        progress: { phase: "ready", percent: 100 },
        browser: { installed: true },
    });
    assert.deepEqual(updates, [
        { phase: "checking" },
        { phase: "downloading" },
        { phase: "downloading", detail: "Downloading 12.5%", percent: 12.5 },
        { phase: "downloading", detail: "Tail done" },
        { phase: "downloading", detail: "Preparing 40%", percent: 40 },
        { phase: "downloading", detail: "Last line" },
        { phase: "verifying" },
        { phase: "ready", percent: 100 },
    ]);
});

test("cancelling a browser job aborts the injected installer", async t => {
    t.after(() => stopBrowserInstalls());
    const started = deferred();
    let installerSignal;
    const job = startBrowserInstall({
        download: true,
        cli: "/fake/playwright-cli.js",
        checkCli: async () => {},
        status: async () => ({ installed: false }),
        run: async (file, args, options) => {
            installerSignal = options.signal;
            started.resolve();
            await new Promise((_, reject) => {
                options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
            });
        },
    });
    await started.promise;
    const waiting = waitForBrowserInstall(job.id, { interval: 1 });
    const rejection = assert.rejects(waiting, /Chromium installation cancelled/);
    const cancelled = cancelBrowserInstall(job.id);
    assert.equal(cancelled.state, "running");
    assert.equal(installerSignal.aborted, true);
    await rejection;
    assert.deepEqual(browserInstall(job.id), {
        id: job.id,
        state: "error",
        progress: { phase: "error", detail: "Chromium installation cancelled." },
        error: "Chromium installation cancelled.",
    });
});
