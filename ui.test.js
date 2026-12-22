import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";

test("standalone controls separate emulation from the optional Apple Simulator", { timeout: 60000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), "device-lab-ui-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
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
    const origin = new URL(ready.toString().trim().split(" ").at(-1)).origin;
    const browser = await chromium.launch({ chromiumSandbox: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin);

    assert.ok(await page.locator("form").isVisible());
    assert.deepEqual(await page.locator("#device option").allTextContents(), [
        "iPhone 13 mini", "iPhone SE", "iPhone 16 Pro", "Pixel 7",
    ]);
    await page.selectOption("#mode", "ios");
    for (const selector of ["#device", "#cpu", "#network", "#rotate"])
        assert.ok(await page.locator(selector).isDisabled(), `${selector} should be emulation-only`);
    assert.ok(await page.locator("#show").isVisible());
    assert.equal(await page.locator("#phone").getAttribute("data-device"), "ios");
    assert.equal(await page.locator("#frame").getAttribute("alt"), "Safari in Apple Simulator");

    await page.selectOption("#mode", "emulate");
    for (const selector of ["#device", "#cpu", "#network", "#rotate"])
        assert.ok(await page.locator(selector).isEnabled(), `${selector} should be re-enabled`);
    assert.ok(await page.locator("#show").isHidden());

    const url = `http://127.0.0.1:${fixture.address().port}/`;
    await page.fill("#url", url);
    await page.selectOption("#cpu", "4");
    await page.selectOption("#network", "4g");
    await page.locator("form button").first().click();
    await page.waitForSelector("#frame:not([hidden])");
    await page.waitForFunction(() => document.querySelector("output").textContent.includes("TTFB"));

    await page.selectOption("#mode", "ios");
    await page.waitForFunction(() => document.querySelector("output").textContent.includes("Apple Simulator is optional"));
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
