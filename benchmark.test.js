import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { benchmark } from "./benchmark.js";
import { observe } from "./observe.js";

const fields = ["cls", "fcp", "lcp", "load", "overflow", "ttfb"];
const config = url => ({ url, device: "mini", cpu: 1, network: "native", landscape: false });
const defaultHtml = `<meta name="viewport" content="width=device-width, initial-scale=1">
    <style>body{margin:0}button{width:420px;height:80px}</style>
    <h1>Benchmark fixture</h1><button>Tap to fix overflow</button>`;

async function scratch(t) {
    const directory = await mkdtemp(join(tmpdir(), "device-lab-benchmark-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return directory;
}

async function fixture(t, html = defaultHtml) {
    const server = createServer((req, res) => {
        res.setHeader("Content-Type", "text/html");
        res.end(html);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    return `http://127.0.0.1:${server.address().port}/`;
}

function creator(browser) {
    const sizes = { mini: [375, 812], pixel: [412, 915] };
    return async settings => {
        const [width, height] = sizes[settings.device];
        const context = await browser.newContext({
            viewport: { width, height }, screen: { width, height }, isMobile: true, hasTouch: true,
        });
        try {
            const page = await context.newPage();
            await page.addInitScript(observe);
            await page.goto(settings.url, { waitUntil: "domcontentloaded" });
            return { page, context };
        } catch (error) {
            await context.close();
            throw error;
        }
    };
}

test("benchmarks medians against the previous matching run and isolates configs", { timeout: 180000 }, async t => {
    const browser = await chromium.launch({ chromiumSandbox: true });
    t.after(() => browser.close());
    const createPage = creator(browser);
    const directory = await scratch(t);
    const settings = config(await fixture(t));

    const first = await benchmark(settings, createPage, directory);
    assert.equal(first.previous, null);
    assert.deepEqual(Object.keys(first.current).sort(), fields);
    assert.ok(first.current.ttfb > 0);
    assert.ok(first.current.fcp > 0);
    assert.ok(first.current.load > 0);
    assert.ok(first.current.lcp === null || first.current.lcp > 0);
    assert.equal(first.current.overflow, 45);

    const files = await readdir(directory);
    assert.equal(files.length, 1);
    assert.match(files[0], /^[0-9a-f]{64}\.json$/);
    const text = await readFile(join(directory, files[0]), "utf8");
    assert.ok(!text.includes("127.0.0.1") && !text.includes("http"));
    const stored = JSON.parse(text);
    assert.deepEqual(Object.keys(stored).sort(), fields);
    for (const value of Object.values(stored))
        assert.ok(value === null || Number.isFinite(value), `stored ${value}`);

    const second = await benchmark(settings, createPage, directory);
    assert.deepEqual(second.previous, first.current);
    assert.equal((await readdir(directory)).length, 1);

    const alias = { ...settings, url: settings.url.replace(/\/$/, "") };
    const equivalent = await benchmark(alias, createPage, directory);
    assert.deepEqual(equivalent.previous, second.current);
    assert.equal((await readdir(directory)).length, 1);

    const phone = await benchmark({ ...settings, device: "pixel" }, createPage, directory);
    assert.equal(phone.previous, null);
    assert.equal(phone.current.overflow, 8);
    assert.equal((await readdir(directory)).length, 2);

    const other = await benchmark({ ...settings, url: `${settings.url}alt` }, createPage, directory);
    assert.equal(other.previous, null);
    assert.equal((await readdir(directory)).length, 3);
});

test("rejects credential URLs before a page is created", async t => {
    const directory = await scratch(t);
    let calls = 0;
    await assert.rejects(
        benchmark(
            config("http://user:secret@127.0.0.1:9/"),
            async () => {
                calls += 1;
                throw Error("Page should not be created.");
            },
            directory,
        ),
        /without credentials/,
    );
    assert.equal(calls, 0);
    assert.deepEqual(await readdir(directory), []);
});

test("layout shifts over a second apart report the largest window, not their sum", { timeout: 60000 }, async t => {
    const browser = await chromium.launch({ chromiumSandbox: true });
    t.after(() => browser.close());
    const shifts = `<meta name="viewport" content="width=device-width, initial-scale=1">
        <style>body{margin:0}#one,#two{width:200px;height:150px;background:#39c}#two{background:#1a7}</style>
        <div id="one"></div><div style="height:360px"></div><div id="two"></div>
        <script>
            setTimeout(() => { document.getElementById("one").style.marginTop = "110px"; }, 300);
            setTimeout(() => { document.getElementById("two").style.marginTop = "-70px"; }, 1800);
        </script>`;
    const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
    const page = await context.newPage();
    await page.addInitScript(observe);
    await page.addInitScript(() => {
        window.deviceLabShifts = [];
        new PerformanceObserver(list => {
            for (const entry of list.getEntries())
                window.deviceLabShifts.push({ time: entry.startTime, value: entry.value });
        }).observe({ type: "layout-shift", buffered: true });
    });
    await page.goto(await fixture(t, shifts), { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.deviceLabShifts.length >= 2, null, { timeout: 20000 });
    const result = await page.evaluate(() => ({
        shifts: window.deviceLabShifts,
        cls: window.deviceLabMetrics().cls,
    }));
    assert.equal(result.shifts.length, 2);
    const [first, second] = result.shifts;
    assert.ok(first.value > 0 && second.value > 0, `shifts ${first.value} and ${second.value}`);
    assert.ok(second.time - first.time > 1000, `clusters ${second.time - first.time} ms apart`);
    assert.ok(Math.abs(result.cls - Math.max(first.value, second.value)) < 1e-9,
        `cls ${result.cls} is not the largest window`);
    assert.ok(result.cls < first.value + second.value, `cls ${result.cls} summed the windows`);
    await context.close();
});
