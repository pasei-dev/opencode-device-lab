import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

process.env.PLAYWRIGHT_BROWSERS_PATH ||= "0";
const { chromium } = await import("playwright");

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const model = (name, suffix) => ({
    identifier: `com.apple.CoreSimulator.SimDeviceType.${suffix}`,
    name,
});
function fakeDevice(number, name, deviceTypeIdentifier) {
    return {
        udid: `00000000-0000-0000-0000-${String(number).padStart(12, "0")}`,
        name, state: "Shutdown", deviceTypeIdentifier,
        runtimeIdentifier: "com.apple.CoreSimulator.SimRuntime.iOS-18-0", runtimeName: "iOS 18.0",
    };
}

async function startCompanion(t) {
    const directory = await mkdtemp(join(tmpdir(), "device-lab-ui-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const companion = spawn(process.execPath, ["server.js", "--managed"], {
        stdio: ["pipe", "pipe", "inherit"],
        env: {
            ...process.env, PLAYWRIGHT_BROWSERS_PATH: "0",
            DEVICE_LAB_SIMULATOR_ID_FILE: join(directory, "missing-simulator-id"),
        },
    });
    t.after(async () => {
        if (companion.exitCode !== null || companion.signalCode !== null) return;
        const exited = once(companion, "exit");
        companion.stdin.end();
        await exited;
    });
    const [ready] = await Promise.race([
        once(companion.stdout, "data"),
        once(companion, "exit").then(() => { throw Error("Device Lab failed to start."); }),
    ]);
    return new URL(ready.toString().trim().split(" ").at(-1)).origin;
}

async function openPage(t) {
    const browser = await chromium.launch({ chromiumSandbox: true });
    t.after(() => browser.close());
    return browser.newPage({ viewport: { width: 1000, height: 800 } });
}

async function openCreate(page) {
    await page.evaluate(() => {
        const select = document.querySelector("#simulator");
        if (select.hidden || !select.options.length) return document.querySelector("#create-simulator").click();
        select.value = "__create";
        select.dispatchEvent(new Event("change"));
    });
    await page.waitForSelector("#create-simulator-dialog[open]");
}

async function startCreate(page, model) {
    await openCreate(page);
    await page.selectOption("#simulator-model", model);
    await page.locator("#create-simulator-model").click();
}

async function mockApi(page, responder) {
    const requests = [];
    await page.route("**/api", async route => {
        const input = route.request().postDataJSON();
        requests.push(input);
        const reply = await responder(input);
        if (!reply) return route.continue();
        return route.fulfill({
            status: reply.status ?? 200, contentType: "application/json", body: JSON.stringify(reply.body),
        });
    });
    return requests;
}

test("standalone controls separate emulation from the optional Apple Simulator", { timeout: 60000 }, async t => {
    const fixture = createServer((request, response) => {
        response.setHeader("Content-Type", "text/html");
        response.end(`<meta name="viewport" content="width=device-width, initial-scale=1">
            <style>body{margin:0}button{width:420px;height:80px}</style>
            <button onclick="this.style.width='200px';document.querySelector('input').focus()">Tap</button>
            <form action="/search"><input name="q"></form>`);
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    t.after(() => {
        fixture.closeAllConnections();
        fixture.close();
    });

    const origin = await startCompanion(t);
    const page = await openPage(t);
    const type = model("iPhone 15", "iPhone-15");
    const installed = fakeDevice(1, "Device Lab — iPhone 15", type.identifier);
    const requests = await mockApi(page, input => {
        if (input.action === "browserStatus") return { body: { installed: true } };
        if (input.action === "simulators") return { body: {
            configured: installed.udid, devices: [installed], deviceTypes: [type],
        } };
        if (input.action === "run" && input.mode === "ios") return { status: 400, body: {
            error: "iOS Simulator is optional. Create a Simulator or use Device emulation.",
        } };
        if (["installSimulator", "simulatorInstall", "cancelSimulatorInstall", "selectSimulator"].includes(input.action))
            throw Error(`Unexpected Simulator API call: ${input.action}`);
        if (["installBrowser", "browserInstall", "cancelBrowserInstall"].includes(input.action))
            throw Error(`Unexpected Chromium API call: ${input.action}`);
        return undefined;
    });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin);

    assert.ok(await page.locator("form").isVisible());
    assert.deepEqual(await page.locator("#device option").allTextContents(), [
        "iPhone 13 mini", "iPhone SE", "iPhone 16 Pro", "Pixel 7",
    ]);
    await page.selectOption("#mode", "ios");
    await page.waitForFunction(udid => document.querySelector("#simulator").value === udid, installed.udid);
    for (const selector of ["#device", "#cpu", "#network", "#rotate"])
        assert.ok(await page.locator(selector).isDisabled(), `${selector} should be emulation-only`);
    assert.ok(await page.locator("#simulator").isVisible(), "#simulator should be visible in standalone iOS mode");
    assert.equal(await page.locator("#show").count(), 0, "the external Simulator button is gone; the pane is the Simulator");
    assert.ok(await page.locator("#create-simulator").isHidden(), "installed Simulators already have a picker");
    assert.ok(await page.locator("#create-simulator-dialog").isHidden(), "the create dialog starts closed");
    assert.equal(await page.locator("#phone").getAttribute("data-device"), "ios");
    assert.equal(await page.locator("#frame").getAttribute("alt"), "Safari in the iOS Simulator");
    assert.notEqual(await page.locator(".hardware").evaluate(hardware => getComputedStyle(hardware).display), "none",
        "the iOS preview keeps the device frame");
    assert.equal(requests.filter(input => input.action === "installSimulator").length, 0, "mode switch must not install");

    await page.selectOption("#mode", "emulate");
    for (const selector of ["#device", "#cpu", "#network", "#rotate"])
        assert.ok(await page.locator(selector).isEnabled(), `${selector} should be re-enabled`);
    assert.ok(await page.locator("#show").isHidden());
    assert.ok(await page.locator("#simulator").isHidden());
    assert.ok(await page.locator("#create-simulator").isHidden());

    const url = `http://127.0.0.1:${fixture.address().port}/`;
    await page.fill("#url", url);
    await page.selectOption("#cpu", "4");
    await page.selectOption("#network", "4g");
    await page.locator("form button").first().click();
    await page.waitForSelector("#frame:not([hidden])");
    await page.waitForFunction(() => document.querySelector("output").textContent.includes("TTFB"));

    await page.selectOption("#mode", "ios");
    await page.waitForFunction(() => document.querySelector("output").textContent.includes("iOS Simulator is optional"));
    assert.ok(await page.locator("#mode").isEnabled(), "mode must remain switchable after an iOS setup error");
    await page.selectOption("#mode", "emulate");
    await page.waitForSelector("#frame:not([hidden])");
    await page.waitForFunction(() => document.querySelector("output").textContent.includes("TTFB"));

    await page.locator("#screen").click({ position: { x: 30, y: 30 } });
    await page.waitForFunction(() => document.querySelector("output").textContent.includes("OVERFLOW 0 px"));
    await page.keyboard.type("mini");
    await page.keyboard.press("Enter");
    await page.waitForFunction(expected => document.querySelector("#url").value === expected, `${url}search?q=mini`);
    assert.deepEqual(errors, []);
});

test("standalone Chromium setup is explicit, pollable, and retries a pending URL", { timeout: 60000 }, async t => {
    const origin = await startCompanion(t);
    const page = await openPage(t);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    let installs = 0;
    let polls = 0;
    const requests = await mockApi(page, async input => {
        if (input.action === "browserStatus") return { body: { installed: false } };
        if (input.action === "simulators") return { body: { configured: null, devices: [], deviceTypes: [] } };
        if (input.action === "installBrowser") {
            installs++;
            return { body: { id: "fake-browser-job", state: "running" } };
        }
        if (input.action === "browserInstall") {
            polls++;
            return { body: polls === 1
                ? { id: input.id, state: "running" }
                : { id: input.id, state: "ready", browser: { installed: true } } };
        }
        if (input.action === "run" && input.mode === "emulate") return { body: {
            id: "fake-browser-run", width: 375, height: 812, mode: "emulate",
        } };
        if (input.action === "frame" && input.id === "fake-browser-run") return { body: {
            image: png, safari: false, width: 375, height: 812, url: "http://example.test/", generation: 0,
            lcp: 1, cls: 0, fcp: 1, ttfb: 1, load: 1, overflow: 0,
        } };
        throw Error(`Unexpected API call: ${input.action}`);
    });
    await page.goto(origin);
    await page.locator("#setup-browser").waitFor({ state: "visible" });
    assert.equal(installs, 0, "startup status must not download Chromium");
    assert.equal(requests.filter(input => input.action === "browserStatus").length, 1);

    await page.selectOption("#mode", "ios");
    await page.waitForFunction(() => document.querySelector("#simulator-status").textContent.includes("No Simulator installed yet"));
    for (const selector of ["#setup-browser", "#cancel-browser-install", "#browser-status"])
        assert.ok(await page.locator(selector).isHidden(), `${selector} must not be an iOS requirement`);
    assert.ok(await page.locator("#create-simulator").isVisible());
    await page.selectOption("#mode", "emulate");
    await page.locator("#setup-browser").waitFor({ state: "visible" });
    assert.equal(installs, 0, "mode switches must not download Chromium");

    await page.fill("#url", "http://example.test/");
    page.once("dialog", async dialog => dialog.dismiss());
    await page.locator("#setup-browser").click();
    assert.equal(installs, 0, "dismissing approval must not start an install");
    assert.equal(requests.filter(input => input.action === "run").length, 0);

    page.once("dialog", async dialog => {
        assert.equal(dialog.type(), "confirm");
        assert.match(dialog.message(), /large Chromium download/);
        assert.match(dialog.message(), /network data/);
        assert.match(dialog.message(), /disk space/);
        await dialog.accept();
    });
    await page.locator("#setup-browser").click();
    await page.waitForFunction(() => document.querySelector("#browser-status").textContent === "Downloading Chromium…");
    assert.ok(await page.locator("#cancel-browser-install").isEnabled());
    await page.waitForSelector("#frame:not([hidden])");
    await page.waitForFunction(() => document.querySelector("output").textContent.includes("TTFB"));

    assert.equal(installs, 1);
    assert.equal(polls, 2);
    assert.equal(requests.find(input => input.action === "installBrowser").download, true);
    assert.equal(requests.filter(input => input.action === "run").length, 1, "ready setup must retry the pending URL");
    assert.equal(requests.find(input => input.action === "run").url, "http://example.test/");
    assert.ok(await page.locator("#setup-browser").isHidden());
    assert.ok(await page.locator("#cancel-browser-install").isHidden());
    assert.equal(await page.locator("#browser-status").textContent(), "Chromium is ready.");
    assert.deepEqual(errors, []);
});

test("standalone Chromium setup cancellation ignores a late poll result", { timeout: 60000 }, async t => {
    const origin = await startCompanion(t);
    const page = await openPage(t);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    let installs = 0;
    let releasePoll = () => {};
    const pollGate = new Promise(resolve => { releasePoll = resolve; });
    t.after(() => releasePoll());
    let notifyPoll = () => {};
    const pollStarted = new Promise(resolve => { notifyPoll = resolve; });
    const requests = await mockApi(page, async input => {
        if (input.action === "browserStatus") return { body: { installed: false } };
        if (input.action === "installBrowser") {
            installs++;
            return { body: { id: "fake-cancel-browser-job", state: "running" } };
        }
        if (input.action === "browserInstall") {
            notifyPoll();
            await pollGate;
            return { body: { id: input.id, state: "ready", browser: { installed: true } } };
        }
        if (input.action === "cancelBrowserInstall") return { body: {
            id: input.id, state: "error", error: "Chromium installation cancelled.",
        } };
        throw Error(`Unexpected API call: ${input.action}`);
    });
    await page.goto(origin);
    await page.locator("#setup-browser").waitFor({ state: "visible" });
    page.once("dialog", async dialog => dialog.accept());
    await page.locator("#setup-browser").click();
    await pollStarted;
    await page.waitForFunction(() => {
        const cancel = document.querySelector("#cancel-browser-install");
        return !cancel.hidden && !cancel.disabled;
    });
    await page.locator("#cancel-browser-install").click();
    await page.waitForFunction(() => document.querySelector("#browser-status").textContent === "Chromium setup cancelled.");
    assert.equal(requests.find(input => input.action === "cancelBrowserInstall").id, "fake-cancel-browser-job");

    releasePoll();
    await page.waitForTimeout(200);
    assert.equal(installs, 1);
    assert.equal(requests.filter(input => input.action === "run").length, 0);
    assert.ok(await page.locator("#setup-browser").isVisible(), "a cancelled job must not mark Chromium installed");
    assert.equal(await page.locator("#browser-status").textContent(), "Chromium setup cancelled.");
    assert.deepEqual(errors, []);
});

test("standalone Chromium cancellation before the start response cancels the late job", { timeout: 60000 }, async t => {
    const origin = await startCompanion(t);
    const page = await openPage(t);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    let releaseStart = () => {};
    const startGate = new Promise(resolve => { releaseStart = resolve; });
    t.after(() => releaseStart());
    let notifyStart = () => {};
    const startStarted = new Promise(resolve => { notifyStart = resolve; });
    const requests = await mockApi(page, async input => {
        if (input.action === "browserStatus") return { body: { installed: false } };
        if (input.action === "installBrowser") {
            notifyStart();
            await startGate;
            return { body: { id: "late-browser-job", state: "running" } };
        }
        if (input.action === "cancelBrowserInstall") return { body: {
            id: input.id, state: "error", error: "Chromium installation cancelled.",
        } };
        throw Error(`Unexpected API call: ${input.action}`);
    });
    await page.goto(origin);
    await page.locator("#setup-browser").waitFor({ state: "visible" });
    await page.fill("#url", "http://example.test/");
    page.once("dialog", async dialog => dialog.accept());
    await page.locator("#setup-browser").click();
    await startStarted;
    assert.ok(await page.locator("#cancel-browser-install").isVisible());
    assert.ok(await page.locator("#cancel-browser-install").isEnabled(), "cancel must work before a job ID arrives");
    await page.locator("#cancel-browser-install").click();
    await page.waitForFunction(() => document.querySelector("#browser-status").textContent === "Cancelling Chromium setup…");
    assert.ok(await page.locator("#setup-browser").isHidden());
    assert.ok(await page.locator("#cancel-browser-install").isDisabled());
    assert.ok(await page.locator("#mode").isDisabled());
    assert.equal(requests.filter(input => input.action === "cancelBrowserInstall").length, 0);

    const lateCancel = page.waitForResponse(response => response.url().endsWith("/api")
        && response.request().postDataJSON()?.action === "cancelBrowserInstall");
    releaseStart();
    const cancelResponse = await lateCancel;
    await cancelResponse.finished();
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
    assert.equal(requests.find(input => input.action === "cancelBrowserInstall").id, "late-browser-job");
    assert.equal(requests.find(input => input.action === "installBrowser").download, true);
    assert.equal(requests.filter(input => input.action === "browserInstall").length, 0, "late start must not begin polling");
    assert.equal(requests.filter(input => input.action === "run").length, 0, "cancellation must clear the pending retry");
    await page.waitForFunction(() => document.querySelector("#browser-status").textContent === "Chromium setup cancelled.");
    assert.ok(await page.locator("#setup-browser").isEnabled());
    assert.ok(await page.locator("#mode").isEnabled());
    assert.deepEqual(errors, []);
});

test("standalone Chromium late cleanup stays owned through failure, retry, and expiry", { timeout: 60000 }, async t => {
    const origin = await startCompanion(t);
    const page = await openPage(t);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    let releaseStart = () => {};
    const startGate = new Promise(resolve => { releaseStart = resolve; });
    let releaseLateCancel = () => {};
    const lateCancelGate = new Promise(resolve => { releaseLateCancel = resolve; });
    let releaseRetryCancel = () => {};
    const retryCancelGate = new Promise(resolve => { releaseRetryCancel = resolve; });
    t.after(() => { releaseStart(); releaseLateCancel(); releaseRetryCancel(); });
    let notifyStart = () => {};
    const startStarted = new Promise(resolve => { notifyStart = resolve; });
    let notifyLateCancel = () => {};
    const lateCancelStarted = new Promise(resolve => { notifyLateCancel = resolve; });
    let notifyRetryCancel = () => {};
    const retryCancelStarted = new Promise(resolve => { notifyRetryCancel = resolve; });
    const requests = await mockApi(page, async input => {
        if (input.action === "browserStatus") return { body: { installed: false } };
        if (input.action === "installBrowser") {
            notifyStart();
            await startGate;
            return { body: { id: "late-browser-job", state: "running" } };
        }
        if (input.action === "cancelBrowserInstall") {
            if (requests.filter(item => item.action === "cancelBrowserInstall").length === 1) {
                notifyLateCancel();
                await lateCancelGate;
                return { status: 500, body: { error: "Late cancellation failed." } };
            }
            notifyRetryCancel();
            await retryCancelGate;
            return { status: 400, body: { error: "Chromium installation job not found.", code: "job-not-found" } };
        }
        throw Error(`Unexpected API call: ${input.action}`);
    });
    await page.goto(origin);
    await page.locator("#setup-browser").waitFor({ state: "visible" });
    page.once("dialog", async dialog => dialog.accept());
    await page.locator("#setup-browser").click();
    await startStarted;
    await page.locator("#cancel-browser-install").click();
    await page.waitForFunction(() => document.querySelector("#browser-status").textContent === "Cancelling Chromium setup…");

    releaseStart();
    await lateCancelStarted;
    assert.ok(await page.locator("#cancel-browser-install").isDisabled());
    assert.ok(await page.locator("#mode").isDisabled());
    releaseLateCancel();
    await page.waitForFunction(() => document.querySelector("#browser-status").textContent === "Late cancellation failed.");
    assert.ok(await page.locator("#cancel-browser-install").isEnabled());
    assert.ok(await page.locator("#mode").isDisabled());
    assert.ok(await page.locator("#setup-browser").isHidden());

    await page.locator("#cancel-browser-install").click();
    await retryCancelStarted;
    assert.ok(await page.locator("#cancel-browser-install").isDisabled());
    assert.ok(await page.locator("#mode").isDisabled());
    releaseRetryCancel();
    await page.waitForFunction(() => document.querySelector("#browser-status").textContent === "Chromium setup cancelled.");
    assert.ok(await page.locator("#setup-browser").isEnabled());
    assert.ok(await page.locator("#mode").isEnabled());
    assert.deepEqual(requests.filter(input => input.action === "cancelBrowserInstall").map(input => input.id),
        ["late-browser-job", "late-browser-job"]);
    assert.equal(requests.filter(input => input.action === "browserInstall").length, 0);
    assert.equal(requests.filter(input => input.action === "run").length, 0);
    assert.deepEqual(errors, []);
});

test("standalone Chromium automatic cleanup excludes overlapping cancellation", { timeout: 60000 }, async t => {
    const origin = await startCompanion(t);
    const page = await openPage(t);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const jobId = "fake-polling-browser-job";
    const message = "Chromium polling failed.";
    let releaseCancel = () => {};
    const cancelGate = new Promise(resolve => { releaseCancel = resolve; });
    t.after(() => releaseCancel());
    let notifyCancel = () => {};
    const cancelStarted = new Promise(resolve => { notifyCancel = resolve; });
    const requests = await mockApi(page, async input => {
        if (input.action === "browserStatus") return { body: { installed: false } };
        if (input.action === "installBrowser") return { body: { id: jobId, state: "running" } };
        if (input.action === "browserInstall") return { status: 503, body: { error: message } };
        if (input.action === "cancelBrowserInstall") {
            if (requests.filter(item => item.action === "cancelBrowserInstall").length === 1) {
                notifyCancel();
                await cancelGate;
                return { status: 500, body: { error: "Cancellation failed." } };
            }
            return { body: { id: jobId, state: "error", error: "Chromium installation cancelled." } };
        }
        throw Error(`Unexpected API call: ${input.action}`);
    });
    await page.goto(origin);
    await page.locator("#setup-browser").waitFor({ state: "visible" });
    page.once("dialog", async dialog => dialog.accept());
    await page.locator("#setup-browser").click();
    await cancelStarted;
    assert.ok(await page.locator("#cancel-browser-install").isDisabled());
    assert.ok(await page.locator("#mode").isDisabled());
    await page.evaluate(() => document.querySelector("#cancel-browser-install").click());
    await page.waitForTimeout(50);
    assert.equal(requests.filter(input => input.action === "cancelBrowserInstall").length, 1);

    releaseCancel();
    await page.waitForFunction(message => {
        const setup = document.querySelector("#setup-browser");
        const cancel = document.querySelector("#cancel-browser-install");
        const status = document.querySelector("#browser-status");
        return status.textContent === message && status.dataset.error === "true"
            && document.querySelector("output").textContent === message
            && setup.hidden && setup.disabled && !cancel.hidden && !cancel.disabled
            && document.querySelector("#mode").disabled;
    }, message);
    assert.equal(requests.filter(input => input.action === "browserInstall").length, 1);

    await page.locator("#cancel-browser-install").click();
    await page.waitForFunction(() => {
        const setup = document.querySelector("#setup-browser");
        const cancel = document.querySelector("#cancel-browser-install");
        return document.querySelector("#browser-status").textContent === "Chromium setup cancelled."
            && !setup.hidden && !setup.disabled && cancel.hidden && !document.querySelector("#mode").disabled;
    });
    assert.deepEqual(requests.filter(input => input.action === "cancelBrowserInstall").map(input => input.id), [jobId, jobId]);
    assert.deepEqual(errors, []);
});

test("a browser-missing run error reveals setup, preserves the error, and retries after approval", { timeout: 60000 }, async t => {
    const origin = await startCompanion(t);
    const page = await openPage(t);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const message = "Chromium headless shell is missing; set up Chromium before emulation.";
    let runs = 0;
    let installs = 0;
    let polls = 0;
    const requests = await mockApi(page, async input => {
        if (input.action === "browserStatus") return { body: { installed: true } };
        if (input.action === "run" && input.mode === "emulate") {
            runs++;
            if (runs === 1) return { status: 400, body: { error: message, code: "browser-missing" } };
            return { body: { id: "fake-retry-browser-run", width: 375, height: 812, mode: "emulate" } };
        }
        if (input.action === "installBrowser") {
            installs++;
            return { body: { id: "fake-retry-browser-job", state: "running" } };
        }
        if (input.action === "browserInstall") {
            polls++;
            return { body: polls === 1
                ? { id: input.id, state: "running" }
                : { id: input.id, state: "ready", browser: { installed: true } } };
        }
        if (input.action === "frame" && input.id === "fake-retry-browser-run") return { body: {
            image: png, safari: false, width: 375, height: 812, url: "http://example.test/", generation: 0,
            lcp: 1, cls: 0, fcp: 1, ttfb: 1, load: 1, overflow: 0,
        } };
        throw Error(`Unexpected API call: ${input.action}`);
    });
    await page.goto(origin);
    await page.waitForFunction(() => document.querySelector("#browser-status").textContent === "Chromium is ready.");
    await page.fill("#url", "http://example.test/");
    await page.locator("form button").first().click();
    await page.locator("#setup-browser").waitFor({ state: "visible" });
    assert.equal(await page.locator("output").textContent(), message);
    assert.equal(await page.locator("#browser-status").textContent(), message);
    assert.equal(runs, 1);
    assert.equal(installs, 0, "a missing-browser error must not download without approval");

    page.once("dialog", async dialog => dialog.accept());
    await page.locator("#setup-browser").click();
    await page.waitForSelector("#frame:not([hidden])");
    await page.waitForFunction(() => document.querySelector("output").textContent.includes("TTFB"));
    assert.equal(runs, 2, "the failed emulation run must be retried after Chromium is ready");
    assert.equal(installs, 1);
    assert.equal(polls, 2);
    assert.equal(requests.filter(input => input.action === "run")[1].url, "http://example.test/");
    assert.equal(await page.locator("#browser-status").textContent(), "Chromium is ready.");
    assert.deepEqual(errors, []);
});

test("standalone Simulator setup is explicit, pollable, cancellable, and uses actual dimensions", { timeout: 60000 }, async t => {
    const origin = await startCompanion(t);
    const page = await openPage(t);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const existingType = model("iPhone 15", "iPhone-15");
    const proMax = model("iPhone 16 Pro Max", "iPhone-16-Pro-Max");
    const existing = fakeDevice(11, "Device Lab — iPhone 15", existingType.identifier);
    const created = fakeDevice(12, "Device Lab — iPhone 16 Pro Max", proMax.identifier);
    let installCount = 0;
    let polls = 0;
    let releaseJob = () => {};
    const jobGate = new Promise(resolve => { releaseJob = resolve; });
    t.after(() => releaseJob());
    const requests = await mockApi(page, async input => {
        if (input.action === "browserStatus") return { body: { installed: true } };
        if (input.action === "simulators") return { body: {
            configured: null, devices: [existing], deviceTypes: [existingType, proMax],
        } };
        if (input.action === "selectSimulator") return { body: input.udid === created.udid ? created : existing };
        if (input.action === "installSimulator") {
            installCount++;
            return { body: { id: installCount === 1 ? "fake-install-job" : "fake-cancel-job", state: "running" } };
        }
        if (input.action === "simulatorInstall") {
            if (input.id === "fake-cancel-job") return { body: { id: input.id, state: "running" } };
            polls++;
            if (polls === 1) return { body: { id: input.id, state: "running" } };
            await jobGate;
            return { body: { id: input.id, state: "ready", device: created } };
        }
        if (input.action === "cancelSimulatorInstall") return { body: {
            id: input.id, state: "error", error: "Simulator installation cancelled.",
        } };
        if (input.action === "run" && input.mode === "ios") return { body: {
            id: "fake-ios-run", width: 440, height: 956, mode: "ios",
        } };
        if (input.action === "frame" && input.id === "fake-ios-run") return { body: {
            image: png, safari: true, width: 440, height: 956,
            url: "http://example.test/", generation: 0,
        } };
        throw Error(`Unexpected API call: ${input.action}`);
    });
    await page.goto(origin);
    await page.selectOption("#device", "pro");
    await page.selectOption("#mode", "ios");
    await page.waitForFunction(() => document.querySelector("#simulator").options.length === 3
        && !document.querySelector("#simulator").disabled);
    assert.equal(installCount, 0, "inventory and mode selection must not start an install");

    await page.selectOption("#simulator", existing.udid);
    await page.waitForFunction(name => document.querySelector("#simulator-status").textContent === `${name} selected.`, existing.name);
    await page.fill("#url", "http://example.test/");
    await openCreate(page);
    await page.selectOption("#simulator-model", proMax.identifier);
    page.once("dialog", async dialog => dialog.dismiss());
    await page.locator("#create-simulator-model").click();
    assert.equal(installCount, 0, "dismissing approval must not start an install");

    page.once("dialog", async dialog => {
        assert.equal(dialog.type(), "confirm");
        assert.match(dialog.message(), /missing, Apple may download a large iOS runtime/);
        await dialog.accept();
    });
    await startCreate(page, proMax.identifier);
    await page.waitForFunction(() => document.querySelector("#simulator-status").textContent === "Setting up iOS…");
    assert.ok(await page.locator("#cancel-simulator-install").isEnabled());
    assert.match(await page.locator("#simulator-status").textContent(), /Setting up iOS/);
    releaseJob();
    await page.waitForFunction(name => document.querySelector("#simulator-status").textContent === `${name} selected.`, created.name);
    await page.locator("form button").first().click();
    await page.waitForSelector("#frame:not([hidden])");
    await page.waitForFunction(() => document.querySelector("#phone").style.getPropertyValue("--width") === "440px"
        && document.querySelector("#phone").style.getPropertyValue("--height") === "956px");
    assert.equal(await page.locator("#phone").evaluate(phone => phone.classList.contains("bare")), false);
    assert.notEqual(await page.locator(".hardware").evaluate(hardware => getComputedStyle(hardware).display), "none");

    const installs = requests.filter(input => input.action === "installSimulator");
    assert.equal(installs.length, 1);
    assert.equal(installs[0].deviceType, proMax.identifier);
    assert.equal(installs[0].download, true);
    assert.equal(polls, 2);
    assert.deepEqual(requests.filter(input => input.action === "selectSimulator").map(input => input.udid),
        [existing.udid, created.udid]);
    const run = requests.find(input => input.action === "run");
    assert.equal(run.simulator, created.udid);
    assert.equal(run.device, "pro", "iOS must not overwrite the emulation preset");
    assert.equal(run.cpu, 1);
    assert.equal(run.network, "native");

    page.once("dialog", async dialog => dialog.accept());
    await startCreate(page, proMax.identifier);
    await page.waitForFunction(() => document.querySelector("#simulator-status").textContent === "Setting up iOS…");
    assert.ok(await page.locator("#cancel-simulator-install").isEnabled());
    await page.locator("#cancel-simulator-install").click();
    await page.waitForFunction(() => document.querySelector("#simulator-status").textContent === "Simulator setup cancelled.");
    assert.equal(requests.find(input => input.action === "cancelSimulatorInstall").id, "fake-cancel-job");
    assert.equal(installCount, 2);
    assert.ok(requests.filter(input => input.action === "installSimulator").every(input => input.download === true));
    assert.deepEqual(errors, []);
});

test("standalone Simulator cancellation before the start response cancels the late job", { timeout: 60000 }, async t => {
    const origin = await startCompanion(t);
    const page = await openPage(t);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const type = model("iPhone 16 Pro", "iPhone-16-Pro");
    let releaseStart = () => {};
    const startGate = new Promise(resolve => { releaseStart = resolve; });
    t.after(() => releaseStart());
    let notifyStart = () => {};
    const startStarted = new Promise(resolve => { notifyStart = resolve; });
    const requests = await mockApi(page, async input => {
        if (input.action === "browserStatus") return { body: { installed: true } };
        if (input.action === "simulators") return { body: { configured: null, devices: [], deviceTypes: [type] } };
        if (input.action === "installSimulator") {
            notifyStart();
            await startGate;
            return { body: { id: "late-simulator-job", state: "running" } };
        }
        if (input.action === "cancelSimulatorInstall") return { body: {
            id: input.id, state: "error", error: "Simulator installation cancelled.",
        } };
        throw Error(`Unexpected API call: ${input.action}`);
    });
    await page.goto(origin);
    await page.selectOption("#mode", "ios");
    await page.waitForFunction(() => {
        const create = document.querySelector("#create-simulator");
        return !create.hidden && !create.disabled;
    });
    page.once("dialog", async dialog => dialog.accept());
    await startCreate(page, type.identifier);
    await startStarted;
    assert.ok(await page.locator("#cancel-simulator-install").isVisible());
    assert.ok(await page.locator("#cancel-simulator-install").isEnabled(), "cancel must work before a job ID arrives");
    await page.locator("#cancel-simulator-install").click();
    await page.waitForFunction(() => document.querySelector("#simulator-status").textContent === "Cancelling Simulator setup…");
    assert.ok(await page.locator("#create-simulator").isDisabled());
    assert.ok(await page.locator("#cancel-simulator-install").isDisabled());
    assert.ok(await page.locator("#mode").isDisabled());
    assert.equal(requests.filter(input => input.action === "cancelSimulatorInstall").length, 0);

    const lateCancel = page.waitForResponse(response => response.url().endsWith("/api")
        && response.request().postDataJSON()?.action === "cancelSimulatorInstall");
    releaseStart();
    const cancelResponse = await lateCancel;
    await cancelResponse.finished();
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
    assert.equal(requests.find(input => input.action === "cancelSimulatorInstall").id, "late-simulator-job");
    const install = requests.find(input => input.action === "installSimulator");
    assert.equal(install.deviceType, type.identifier);
    assert.equal(install.download, true);
    assert.equal(requests.filter(input => input.action === "simulatorInstall").length, 0, "late start must not begin polling");
    assert.equal(requests.filter(input => input.action === "selectSimulator").length, 0);
    assert.equal(requests.filter(input => input.action === "run").length, 0);
    await page.waitForFunction(() => document.querySelector("#simulator-status").textContent === "Simulator setup cancelled.");
    assert.ok(await page.locator("#create-simulator").isEnabled());
    assert.ok(await page.locator("#mode").isEnabled());
    assert.deepEqual(errors, []);
});

test("standalone Simulator late cleanup failure retains retry and expiry releases it", { timeout: 60000 }, async t => {
    const origin = await startCompanion(t);
    const page = await openPage(t);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const type = model("iPhone 16 Pro", "iPhone-16-Pro");
    let releaseStart = () => {};
    const startGate = new Promise(resolve => { releaseStart = resolve; });
    t.after(() => releaseStart());
    let notifyStart = () => {};
    const startStarted = new Promise(resolve => { notifyStart = resolve; });
    const requests = await mockApi(page, async input => {
        if (input.action === "browserStatus") return { body: { installed: true } };
        if (input.action === "simulators") return { body: { configured: null, devices: [], deviceTypes: [type] } };
        if (input.action === "installSimulator") {
            notifyStart();
            await startGate;
            return { body: { id: "late-simulator-job", state: "running" } };
        }
        if (input.action === "cancelSimulatorInstall") {
            const attempt = requests.filter(item => item.action === "cancelSimulatorInstall").length;
            return attempt === 1
                ? { status: 500, body: { error: "Late Simulator cancellation failed." } }
                : { status: 400, body: { error: "Simulator installation job not found.", code: "job-not-found" } };
        }
        throw Error(`Unexpected API call: ${input.action}`);
    });
    await page.goto(origin);
    await page.selectOption("#mode", "ios");
    await page.waitForFunction(() => {
        const create = document.querySelector("#create-simulator");
        return !create.hidden && !create.disabled;
    });
    page.once("dialog", async dialog => dialog.accept());
    await startCreate(page, type.identifier);
    await startStarted;
    await page.locator("#cancel-simulator-install").click();
    releaseStart();
    await page.waitForFunction(() => document.querySelector("#simulator-status").textContent === "Late Simulator cancellation failed.");
    assert.ok(await page.locator("#cancel-simulator-install").isEnabled());
    assert.ok(await page.locator("#mode").isDisabled());

    await page.locator("#cancel-simulator-install").click();
    await page.waitForFunction(() => document.querySelector("#simulator-status").textContent === "Simulator setup cancelled.");
    assert.ok(await page.locator("#create-simulator").isEnabled());
    assert.ok(await page.locator("#mode").isEnabled());
    assert.deepEqual(requests.filter(input => input.action === "cancelSimulatorInstall").map(input => input.id),
        ["late-simulator-job", "late-simulator-job"]);
    assert.equal(requests.filter(input => input.action === "simulatorInstall").length, 0);
    assert.equal(requests.filter(input => input.action === "selectSimulator").length, 0);
    assert.deepEqual(errors, []);
});

test("standalone Simulator automatic cleanup excludes overlapping cancellation", { timeout: 60000 }, async t => {
    const origin = await startCompanion(t);
    const page = await openPage(t);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const type = model("iPhone 16 Pro", "iPhone-16-Pro");
    const jobId = "fake-polling-simulator-job";
    const message = "Simulator polling failed.";
    let releaseCancel = () => {};
    const cancelGate = new Promise(resolve => { releaseCancel = resolve; });
    t.after(() => releaseCancel());
    let notifyCancel = () => {};
    const cancelStarted = new Promise(resolve => { notifyCancel = resolve; });
    const requests = await mockApi(page, async input => {
        if (input.action === "browserStatus") return { body: { installed: true } };
        if (input.action === "simulators") return { body: { configured: null, devices: [], deviceTypes: [type] } };
        if (input.action === "installSimulator") return { body: { id: jobId, state: "running" } };
        if (input.action === "simulatorInstall") return { status: 503, body: { error: message } };
        if (input.action === "cancelSimulatorInstall") {
            if (requests.filter(item => item.action === "cancelSimulatorInstall").length === 1) {
                notifyCancel();
                await cancelGate;
                return { status: 500, body: { error: "Cancellation failed." } };
            }
            return { body: { id: jobId, state: "error", error: "Simulator installation cancelled." } };
        }
        throw Error(`Unexpected API call: ${input.action}`);
    });
    await page.goto(origin);
    await page.selectOption("#mode", "ios");
    await page.waitForFunction(() => {
        const create = document.querySelector("#create-simulator");
        return !create.hidden && !create.disabled;
    });
    page.once("dialog", async dialog => dialog.accept());
    await startCreate(page, type.identifier);
    await cancelStarted;
    assert.ok(await page.locator("#cancel-simulator-install").isDisabled());
    assert.ok(await page.locator("#mode").isDisabled());
    await page.evaluate(() => document.querySelector("#cancel-simulator-install").click());
    await page.waitForTimeout(50);
    assert.equal(requests.filter(input => input.action === "cancelSimulatorInstall").length, 1);

    releaseCancel();
    await page.waitForFunction(message => {
        const setup = document.querySelector("#create-simulator");
        const cancel = document.querySelector("#cancel-simulator-install");
        const status = document.querySelector("#simulator-status");
        return status.textContent === message && status.dataset.error === "true"
            && document.querySelector("output").textContent === message
            && setup.disabled && !cancel.hidden && !cancel.disabled
            && document.querySelector("#mode").disabled;
    }, message);
    assert.equal(requests.filter(input => input.action === "simulatorInstall").length, 1);
    assert.equal(requests.filter(input => input.action === "selectSimulator").length, 0);

    await page.locator("#cancel-simulator-install").click();
    await page.waitForFunction(() => {
        const setup = document.querySelector("#create-simulator");
        const cancel = document.querySelector("#cancel-simulator-install");
        return document.querySelector("#simulator-status").textContent === "Simulator setup cancelled."
            && !setup.disabled && cancel.hidden && !document.querySelector("#mode").disabled;
    });
    assert.deepEqual(requests.filter(input => input.action === "cancelSimulatorInstall").map(input => input.id), [jobId, jobId]);
    assert.deepEqual(errors, []);
});

test("Apple chrome draws the side buttons behind the body and clicks the real one", { timeout: 60000 }, async t => {
    const origin = await startCompanion(t);
    const page = await openPage(t);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
        window.deviceLabMessages = [];
        Object.defineProperty(window, "opencode", { configurable: true, value: {
            postMessage(message) { window.deviceLabMessages.push(message); },
        } });
    });
    const type = model("iPhone 16 Pro", "iPhone-16-Pro");
    const installed = fakeDevice(22, "Device Lab — iPhone 16 Pro", type.identifier);
    const chrome = {
        mask: "/chrome/phone11/mask.png", bezel: 18, radius: 62, artwork: 110,
        images: {
            topLeft: "/chrome/phone11/topLeft.png", topRight: "/chrome/phone11/topRight.png",
            bottomLeft: "/chrome/phone11/bottomLeft.png", bottomRight: "/chrome/phone11/bottomRight.png",
            top: "/chrome/phone11/top.png", bottom: "/chrome/phone11/bottom.png",
            left: "/chrome/phone11/left.png", right: "/chrome/phone11/right.png",
        },
        buttons: [
            { name: "mute", title: "Mute", image: "/chrome/phone11/button-0.png",
              imageDown: "/chrome/phone11/button-0-down.png", side: "left",
              x: 8, y: 138, width: 16, height: 32, usagePage: 11, usage: 46 },
            { name: "power", title: "Sleep/Wake", image: "/chrome/phone11/button-1.png",
              imageDown: "/chrome/phone11/button-1-down.png", side: "right",
              x: -8, y: 229, width: 16, height: 64, usagePage: 12, usage: 48 },
        ],
    };
    const requests = await mockApi(page, async input => {
        if (input.action === "simulators") return { body: {
            configured: installed.udid, devices: [installed], deviceTypes: [type],
        } };
        if (input.action === "run" && input.mode === "ios") return { body: {
            id: "chrome-run", width: 402, height: 874, mode: "ios",
        } };
        if (input.action === "frame" && input.id === "chrome-run") return { body: {
            image: png, safari: true, width: 1206, height: 2622,
            url: "http://example.test/", generation: 0,
            device: {
                deviceType: type.identifier, name: type.name,
                points: { width: 402, height: 874 },
            },
        } };
        if (input.action === "chrome") return { body: { chrome } };
        if (input.action === "button") return { body: { input: "button", name: input.name } };
        throw Error(`Unexpected API call: ${input.action}`);
    });
    await page.goto(`${origin}/#rune`);
    await page.waitForFunction(() => window.deviceLabMessages.some(message => message.ready));
    await page.evaluate(config => window.dispatchEvent(new CustomEvent("opencode:message", {
        detail: { config, run: true },
    })), {
        mode: "ios", device: "pro", simulator: installed.udid, cpu: 1, network: "native",
        landscape: false, bare: false, url: "http://example.test/",
    });
    await page.waitForFunction(() => document.querySelectorAll("#shell .button").length === 2);
    assert.equal(await page.locator("#phone").getAttribute("data-chrome"), "true");

    const order = await page.evaluate(() => {
        const children = [...document.querySelector("#shell").children];
        return {
            base: children.indexOf(document.querySelector("#shell .base")),
            buttons: [...document.querySelectorAll("#shell .button")].map(button => children.indexOf(button)),
        };
    });
    assert.ok(order.buttons.every(index => index >= 0 && index < order.base),
        "the body must paint over the buttons so only the part past its edge shows");
    assert.equal(await page.locator("#shell .button").first().evaluate(button => getComputedStyle(button).clipPath),
        "none", "the body hides the inboard half; clipping the hit area would break hover");

    const button = page.locator("#shell .button").first();
    const before = await button.boundingBox();
    assert.ok(before.width > 0 && before.height > 0, "the mute button has no hit area");
    assert.equal(await button.evaluate(element => getComputedStyle(element.querySelector(".art.down")).opacity), "0");
    await page.mouse.move(before.x + 4, before.y + before.height / 2);
    await page.waitForTimeout(250);
    const hovered = await button.evaluate(element => ({
        hover: element.matches(":hover"),
        clip: getComputedStyle(element).clipPath,
        transform: getComputedStyle(element.querySelector(".art")).transform,
        filter: getComputedStyle(element.querySelector(".art")).filter,
    }));
    assert.equal(hovered.hover, true, "hover must survive the artwork moving out");
    const hoverX = Number(/matrix\(1, 0, 0, 1, (-?[\d.]+),/.exec(hovered.transform)?.[1]);
    assert.ok(hoverX < -1, `hover moves the artwork out, not the hit area: ${hovered.transform}`);
    assert.notEqual(hovered.filter, "none", "hover brightens the button");
    const after = await button.boundingBox();
    assert.deepEqual([after.x, after.y, after.width, after.height], [before.x, before.y, before.width, before.height],
        "the artwork moves; the pointer target stays put");

    await page.mouse.down();
    await page.waitForFunction(() => getComputedStyle(document.querySelector("#shell .button .art.down")).opacity === "1");
    await page.waitForTimeout(200);
    const pressed = await button.evaluate(element => ({
        transform: getComputedStyle(element.querySelector(".art")).transform,
        rest: getComputedStyle(element.querySelector(".art:not(.down)")).opacity,
    }));
    const pressX = Number(/matrix\(1, 0, 0, 1, (-?[\d.]+),/.exec(pressed.transform)?.[1]);
    assert.ok(pressX > 0 && pressX < -hoverX, `a click sinks the artwork toward the body: ${pressed.transform}`);
    assert.equal(pressed.rest, "0", "the pressed artwork replaces the normal one");
    await page.mouse.up();
    await page.waitForFunction(() => document.querySelector("output").textContent.length >= 0);
    await page.waitForTimeout(150);
    assert.deepEqual(requests.filter(input => input.action === "button").map(input => input.name), ["mute"],
        "clicking the pane's mute button must press the Simulator's own button");
    assert.deepEqual(errors, []);
});

test("embedded Rune keeps native controls and accepts Simulator UDIDs and actual dimensions", { timeout: 60000 }, async t => {
    const origin = await startCompanion(t);
    const page = await openPage(t);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
        window.deviceLabMessages = [];
        Object.defineProperty(window, "opencode", { configurable: true, value: {
            postMessage(message) { window.deviceLabMessages.push(message); },
        } });
    });
    const type = model("iPhone 16 Pro", "iPhone-16-Pro");
    const installed = fakeDevice(21, "Device Lab — iPhone 16 Pro", type.identifier);
    let releaseFrame = () => {};
    const frameGate = new Promise(resolve => { releaseFrame = resolve; });
    t.after(() => releaseFrame());
    const requests = await mockApi(page, async input => {
        if (input.action === "simulators") return { body: { configured: null, devices: [], deviceTypes: [] } };
        if (input.action === "selectSimulator") return { body: installed };
        if (input.action === "installSimulator") return { body: { id: "embedded-job", state: "running" } };
        if (input.action === "simulatorInstall") return { body: { id: input.id, state: "running" } };
        if (input.action === "cancelSimulatorInstall") return { body: { id: input.id, state: "error" } };
        if (input.action === "run" && input.mode === "ios") return { body: {
            id: "embedded-ios-run", width: 393, height: 852, mode: "ios",
        } };
        if (input.action === "frame" && input.id === "embedded-ios-run") {
            await frameGate;
            return { body: {
                image: png, safari: true, width: 852, height: 393,
                url: "http://example.test/", generation: 0,
            } };
        }
        throw Error(`Unexpected API call: ${input.action}`);
    });
    await page.goto(`${origin}/#rune`);
    await page.waitForFunction(() => window.deviceLabMessages.some(message => message.ready));
    assert.ok(await page.locator("form").isHidden());
    for (const selector of ["#simulator", "#create-simulator", "#cancel-simulator-install",
        "#simulator-status", "#setup-browser", "#cancel-browser-install", "#browser-status"])
        assert.ok(await page.locator(selector).evaluate(control => control.hidden), `${selector} must remain native-Rune-owned`);
    assert.ok(await page.locator("#create-simulator-dialog").isHidden(), "Rune must not open the standalone create dialog");

    await page.evaluate(config => window.dispatchEvent(new CustomEvent("opencode:message", {
        detail: { config, run: true },
    })), {
        mode: "ios", device: "pro", simulator: installed.udid, cpu: 1, network: "native",
        landscape: false, bare: false, url: "http://example.test/",
    });
    await page.waitForFunction(() => document.querySelector("#phone").style.getPropertyValue("--width") === "393px"
        && document.querySelector("#phone").style.getPropertyValue("--height") === "852px");
    const run = requests.find(input => input.action === "run");
    assert.equal(run.simulator, installed.udid);
    assert.equal(run.device, "pro");
    assert.equal(requests.filter(input => input.action === "simulators").length, 0);
    releaseFrame();
    await page.waitForSelector("#frame:not([hidden])");
    await page.waitForFunction(() => document.querySelector("#phone").style.getPropertyValue("--width") === "852px"
        && document.querySelector("#phone").style.getPropertyValue("--height") === "393px");
    assert.equal(await page.locator("#phone").evaluate(phone => phone.classList.contains("bare")), false);
    assert.equal(requests.filter(input => ["installSimulator", "simulatorInstall", "cancelSimulatorInstall", "selectSimulator"]
        .includes(input.action)).length, 0);
    assert.equal(requests.filter(input => ["browserStatus", "installBrowser", "browserInstall", "cancelBrowserInstall"]
        .includes(input.action)).length, 0, "embedded Rune must leave Chromium status and setup to native controls");
    assert.deepEqual(errors, []);
});

test("embedded Rune acknowledges agent opens after frames and actions with request IDs", { timeout: 60000 }, async t => {
    const origin = await startCompanion(t);
    const page = await openPage(t);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
        window.deviceLabMessages = [];
        Object.defineProperty(window, "opencode", { configurable: true, value: {
            postMessage(message) { window.deviceLabMessages.push(message); },
        } });
    });
    const runId = "fake-agent-run";
    const openRequestId = "12345678-1234-1234-1234-123456789012";
    const actionRequestId = "abcdefab-cdef-abcd-efab-cdefabcdefab";
    const screenshotRequestId = "11111111-1111-1111-1111-111111111111";
    const errorRequestId = "00000000-0000-0000-0000-000000000001";
    const errorMessage = "Agent action failed.";
    const screenshotResult = {
        name: "Device Lab mini 1700000000000.png", image: png, width: 1, height: 1,
        url: "http://example.test/", generation: 0, mode: "emulate",
    };
    let releaseFrame = () => {};
    const frameGate = new Promise(resolve => { releaseFrame = resolve; });
    t.after(() => releaseFrame());
    let notifyFrame = () => {};
    const frameStarted = new Promise(resolve => { notifyFrame = resolve; });
    let frames = 0;
    const requests = await mockApi(page, async input => {
        if (input.action === "run") return { body: {
            id: runId, width: 375, height: 812, mode: "emulate",
        } };
        if (input.action === "frame" && input.id === runId) {
            frames++;
            if (frames === 1) {
                notifyFrame();
                await frameGate;
            }
            return { body: {
                image: png, safari: false, width: 375, height: 812,
                url: "http://example.test/", generation: 0,
                lcp: 1, cls: 0, fcp: 1, ttfb: 1, load: 1, overflow: 0,
            } };
        }
        if (input.action === "tap" || input.action === "text") return { body: {
            ok: true, action: input.action, id: input.id, x: input.x, y: input.y,
        } };
        if (input.action === "screenshot" && input.id === runId) return { body: screenshotResult };
        if (input.action === "fail") return { status: 500, body: { error: errorMessage } };
        throw Error(`Unexpected API call: ${input.action}`);
    });
    await page.goto(`${origin}/#rune`);
    await page.waitForFunction(() => window.deviceLabMessages.some(message => message.ready));
    await page.evaluate(detail => window.dispatchEvent(new CustomEvent("opencode:message", { detail })), {
        config: {
            mode: "emulate", device: "mini", cpu: 1, network: "native",
            landscape: false, bare: false, url: "http://example.test/",
        },
        run: true,
        requestId: openRequestId,
    });
    await frameStarted;
    const pending = await page.evaluate(() => window.deviceLabMessages);
    assert.equal(pending.some(message => message.requestId === openRequestId), false,
        "open must not be acknowledged before its first frame");
    assert.ok(pending.some(message => message.busy === true));

    releaseFrame();
    await page.waitForFunction(requestId => window.deviceLabMessages.some(message => message.requestId === requestId),
        openRequestId);
    await page.waitForSelector("#frame:not([hidden])");
    const openedReports = await page.evaluate(() => window.deviceLabMessages);
    const frameReportIndex = openedReports.findIndex(message => message.busy === false && message.generation === 0);
    const openReportIndex = openedReports.findIndex(message => message.requestId === openRequestId);
    assert.ok(frameReportIndex >= 0);
    assert.ok(openReportIndex > frameReportIndex, "open acknowledgement must follow the frame report");
    assert.deepEqual(openedReports[openReportIndex], {
        requestId: openRequestId,
        result: { id: runId, width: 375, height: 812, mode: "emulate" },
    });

    await page.evaluate(detail => window.dispatchEvent(new CustomEvent("opencode:message", { detail })), {
        action: "tap",
        fields: { x: 30, y: 40, id: "field-run", action: "text" },
        requestId: actionRequestId,
    });
    await page.waitForFunction(requestId => window.deviceLabMessages.some(message => message.requestId === requestId),
        actionRequestId);
    const tap = requests.find(input => input.action === "tap");
    assert.ok(tap);
    assert.equal(tap.id, runId);
    assert.equal(tap.x, 30);
    assert.equal(tap.y, 40);
    const actionReport = await page.evaluate(requestId => window.deviceLabMessages.find(message =>
        message.requestId === requestId), actionRequestId);
    assert.deepEqual(actionReport, {
        requestId: actionRequestId,
        result: { ok: true, action: "tap", id: runId, x: 30, y: 40 },
    });

    await page.evaluate(detail => window.dispatchEvent(new CustomEvent("opencode:message", { detail })), {
        action: "screenshot", fields: {}, requestId: screenshotRequestId,
    });
    await page.waitForFunction(requestId => window.deviceLabMessages.some(message => message.requestId === requestId),
        screenshotRequestId);
    const screenshot = requests.find(input => input.action === "screenshot");
    assert.equal(screenshot.id, runId);
    const screenshotReport = await page.evaluate(requestId => window.deviceLabMessages.find(message =>
        message.requestId === requestId), screenshotRequestId);
    assert.deepEqual(screenshotReport, { requestId: screenshotRequestId, result: screenshotResult });
    assert.ok(await page.evaluate(name => window.deviceLabMessages.some(report =>
        report.notice === `Saved ${name} in Downloads`), screenshotResult.name));

    await page.evaluate(detail => window.dispatchEvent(new CustomEvent("opencode:message", { detail })), {
        action: "fail", fields: {}, requestId: errorRequestId,
    });
    await page.waitForFunction(requestId => window.deviceLabMessages.some(message => message.requestId === requestId),
        errorRequestId);
    const errorReport = await page.evaluate(requestId => window.deviceLabMessages.find(message =>
        message.requestId === requestId), errorRequestId);
    assert.deepEqual(errorReport, { requestId: errorRequestId, error: errorMessage });
    assert.ok(await page.evaluate(message => window.deviceLabMessages.some(report =>
        report.commandError === message), errorMessage));
    assert.deepEqual(errors, []);
});
