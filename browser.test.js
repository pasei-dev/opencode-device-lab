import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import {
    browserInstall,
    browserStatus,
    downloadBrowser,
    startBrowserInstall,
    waitForBrowserInstall,
} from "./browser.js";

const execute = promisify(execFile);

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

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
        run: async () => { calls++; },
    };
    await assert.rejects(downloadBrowser(options), /Explicit Chromium download approval/);
    assert.throws(() => startBrowserInstall({ download: false }), /Explicit Chromium download approval/);
    assert.throws(() => startBrowserInstall({}), /Explicit Chromium download approval/);
    assert.equal(calls, 0);
});

test("approved installation uses package Node and verifies the headless shell afterwards", async () => {
    const controller = new AbortController();
    const calls = [];
    let checks = 0;
    const result = await downloadBrowser({
        download: true,
        signal: controller.signal,
        root: "/package",
        node: "/node",
        cli: "/package/playwright-cli.js",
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
    assert.equal(calls[0].options.timeout, 30 * 60 * 1000);
});

test("an existing headless shell does not invoke the installer", async () => {
    let runs = 0;
    const result = await downloadBrowser({
        download: true,
        status: async () => ({ installed: true }),
        run: async () => { runs++; },
    });
    assert.deepEqual(result, { installed: true, already: true });
    assert.equal(runs, 0);
});

test("browser jobs expose their installed result through the polling contract", async () => {
    const pending = deferred();
    const job = startBrowserInstall({ download: true, install: () => pending.promise });
    assert.equal(job.state, "running");
    const waiting = waitForBrowserInstall(job.id, { interval: 1 });
    pending.resolve({ installed: true });
    assert.deepEqual(await waiting, { installed: true });
    assert.equal(browserInstall(job.id).state, "ready");
});
