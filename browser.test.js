import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import test from "node:test";
import {
    browserInstall,
    browserStatus,
    downloadBrowser,
    playwrightCli,
    startBrowserInstall,
    waitForBrowserInstall,
} from "./browser.js";

const execute = promisify(execFile);

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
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
    assert.equal(calls[0].options.timeout, 30 * 60 * 1000);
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
    let runs = 0;
    const result = await downloadBrowser({
        download: true,
        status: async () => ({ installed: true }),
        resolveCli: () => { throw Error("CLI resolution must follow the installed-status check"); },
        checkCli: async () => { throw Error("CLI check must follow the installed-status check"); },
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
