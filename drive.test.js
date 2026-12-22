import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";

const exec = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const pause = ms => new Promise(done => setTimeout(done, ms));
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const page = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
    <style>body{margin:0}button{width:420px;height:80px}.tall{height:2400px;background:linear-gradient(#fff,#000)}</style>
    <button onclick="this.style.width='200px';document.querySelector('input').focus()">Tap to fix overflow</button>
    <form action="/search"><input name="q"></form>
    <div class="tall"></div>
    <script>
        let marked = false;
        addEventListener("scroll", () => {
            if (marked || scrollY < 200) return;
            marked = true;
            history.replaceState(null, "", location.pathname + location.search + "#scrolled");
        }, { passive: true });
    </script>`;

async function scratch(t) {
    const directory = await mkdtemp(join(tmpdir(), "device-lab-drive-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return directory;
}

async function waitForFile(path) {
    for (let attempt = 0; attempt < 100; attempt++) {
        try {
            await stat(path);
            return;
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
        }
        await pause(50);
    }
    throw Error(`Timed out waiting for ${path}.`);
}

async function fixture(t) {
    const server = createServer((request, response) => {
        response.setHeader("Content-Type", "text/html");
        response.end(page);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    return `http://127.0.0.1:${server.address().port}/`;
}

// Runs the CLI itself, so every assertion crosses the process boundary.
function drive(args, options = {}) {
    const started = Date.now();
    return exec(process.execPath, [join(here, "drive.js"), ...args], {
        cwd: here, timeout: 180000, maxBuffer: 16 * 1024 * 1024, ...options,
    }).then(
        ({ stdout, stderr }) => ({ code: 0, stdout, stderr, elapsed: Date.now() - started }),
        error => ({
            code: typeof error.code === "number" ? error.code : 1,
            stdout: error.stdout ?? "", stderr: error.stderr ?? "", elapsed: Date.now() - started,
        }),
    );
}

function browserEnv(directory, cli, log) {
    const env = {
        ...process.env,
        DEVICE_LAB_CHROMIUM_EXECUTABLE: join(directory, "chromium"),
        DEVICE_LAB_PLAYWRIGHT_CLI: cli,
        DEVICE_LAB_INSTALL_LOG: log,
        DEVICE_LAB_RESULTS: join(directory, "results"),
        DEVICE_LAB_NODE_BIN: process.execPath,
    };
    delete env.PLAYWRIGHT_BROWSERS_PATH;
    return env;
}

async function tagged(tag) {
    const { stdout } = await exec("ps", ["-E", "-A", "-o", "pid=,command="], { maxBuffer: 64 * 1024 * 1024 });
    return stdout.split("\n").filter(line => line.includes(tag)).map(line => Number(line.trim().split(/\s+/, 1)[0]));
}

test("drives a real page through input, history, scroll, benchmark and capture", { timeout: 240000 }, async t => {
    const directory = await scratch(t);
    const results = join(directory, "results");
    const downloads = join(directory, "downloads");
    await mkdir(downloads, { recursive: true });
    const tag = `device-lab-drive-${randomUUID()}`;
    const url = await fixture(t);
    const capture = join(directory, "final.jpg");
    const sequence = [
        { frame: {} }, { tap: { x: 30, y: 30 } }, { frame: {} },
        { text: { text: "mini" } }, { key: { key: "Enter" } }, { wait: { ms: 250 } },
        { frame: {} }, { back: {} }, { frame: {} }, { forward: {} }, { frame: {} },
        { scroll: { dy: 600 } }, { wait: { ms: 300 } }, { frame: {} },
        { reload: {} }, { frame: {} }, { benchmark: {} }, { screenshot: {} }, { benchmark: {} },
    ];
    const env = {
        ...process.env, DEVICE_LAB_RESULTS: results, DEVICE_LAB_DOWNLOADS: downloads, DEVICE_LAB_TEST_TAG: tag,
    };
    delete env.PLAYWRIGHT_BROWSERS_PATH;
    const run = await drive([
        url, "--device", "mini", "--cpu", "4", "--network", "4g",
        ...sequence.flatMap(item => ["--action", JSON.stringify(item)]), "--capture", capture,
    ], { env });
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stderr, "");

    const lines = run.stdout.trim().split("\n");
    assert.equal(lines.length, 1, "stdout should hold exactly one JSON object");
    const report = JSON.parse(lines[0]);
    assert.equal(report.ok, true);
    assert.equal(report.mode, "emulate");
    assert.deepEqual([report.width, report.height], [375, 812]);
    assert.deepEqual(
        report.results.map(item => item.action),
        sequence.map(item => Object.keys(item)[0]),
    );
    assert.ok(report.results.every(item => !("image" in item)), "base64 images are stripped");

    const before = report.results[0];
    assert.equal(before.url, url);
    assert.equal(before.overflow, 45);
    assert.ok(before.ttfb > 0);
    const tapped = report.results[2];
    assert.equal(tapped.overflow, 0);
    assert.ok(tapped.fcp > 0);
    assert.equal(report.results[6].url, `${url}search?q=mini`);
    assert.equal(report.results[6].back, true);
    assert.equal(report.results[8].url, url);
    assert.equal(report.results[8].forward, true);
    assert.equal(report.results[10].url, `${url}search?q=mini`);
    assert.equal(report.results[13].url, `${url}search?q=mini#scrolled`);
    assert.equal(report.results[15].url, `${url}search?q=mini#scrolled`);
    assert.ok(report.results[15].generation > report.results[13].generation, "reload should navigate the current page");

    const comparison = report.results[16];
    assert.equal(comparison.previous, null);
    for (const field of ["ttfb", "fcp", "load", "overflow"])
        assert.ok(Number.isFinite(comparison.current[field]), `benchmark ${field}`);
    for (const field of ["lcp", "cls"])
        assert.ok(comparison.current[field] === null || Number.isFinite(comparison.current[field]), field);

    const shot = report.results[17];
    assert.match(shot.name, /^Device Lab mini \d+\.png$/);
    assert.equal(shot.path, join(downloads, shot.name));
    const image = await readFile(shot.path);
    assert.ok(image.subarray(0, 8).equals(png), "screenshot is a PNG");
    assert.equal((await stat(shot.path)).mode & 0o777, 0o600);

    const repeated = report.results[18];
    assert.deepEqual(repeated.previous, comparison.current);
    for (const field of ["ttfb", "fcp", "load", "overflow"])
        assert.ok(Number.isFinite(repeated.current[field]), `repeat ${field}`);

    assert.equal(report.frame.url, `${url}search?q=mini#scrolled`);
    assert.equal(report.frame.overflow, 45);
    assert.ok(report.frame.ttfb > 0);
    assert.equal(typeof report.frame.generation, "number");
    assert.ok(!("image" in report.frame));

    assert.equal(report.capture, capture);
    const last = await readFile(capture);
    assert.equal(last.subarray(0, 3).toString("hex"), "ffd8ff", "capture is a JPEG");
    assert.equal((await stat(capture)).mode & 0o777, 0o600);

    let leftovers = await tagged(tag);
    for (let attempt = 0; leftovers.length && attempt < 50; attempt++) {
        await pause(100);
        leftovers = await tagged(tag);
    }
    assert.deepEqual(leftovers, [], "the companion should exit with the CLI");
});

test("settles Enter navigation before an immediate benchmark", { timeout: 90000 }, async t => {
    const directory = await scratch(t);
    const env = { ...process.env, DEVICE_LAB_RESULTS: join(directory, "results") };
    delete env.PLAYWRIGHT_BROWSERS_PATH;
    const url = await fixture(t);
    const run = await drive([
        url,
        "--action", '{"action":"tap","x":30,"y":30}',
        "--action", '{"action":"text","text":"mini"}',
        "--action", '{"action":"key","key":"Enter"}',
        "--action", '{"action":"benchmark"}',
    ], { env });
    assert.equal(run.code, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.deepEqual(report.results.map(item => item.action), ["tap", "text", "key", "benchmark"]);
    assert.equal(report.frame.url, `${url}search?q=mini`);
    assert.ok(Number.isFinite(report.results[3].current.ttfb));
    assert.ok(Number.isFinite(report.results[3].current.overflow));
});

test("--help documents the interface without starting a companion", { timeout: 30000 }, async () => {
    const run = await drive(["--help"]);
    assert.equal(run.code, 0);
    assert.equal(run.stderr, "");
    assert.match(run.stdout, /Usage:\n {2}node drive\.js <http\(s\):\/\/url>/);
    for (const flag of ["--mode", "--device", "--simulator", "--cpu", "--network", "--landscape", "--download-browser", "--action", "--capture"])
        assert.ok(run.stdout.includes(flag), flag);
    for (const name of ["tap", "text", "key", "scroll", "reload", "wait", "benchmark", "screenshot"])
        assert.ok(run.stdout.includes(name), name);
    assert.match(run.stdout, /--download-browser\s+Explicit approval for a large Playwright Chromium/);
    assert.match(run.stdout, /download; emulation only \(default: false\)/);
    assert.match(run.stdout, /iOS runtime and its download are optional/);
    assert.match(run.stdout, /only needed for --mode ios/);
    assert.ok(!run.stdout.includes("Device Lab: http"), "help must not start the companion");
});

test("rejects --download-browser for iOS before spawning", { timeout: 30000 }, async t => {
    const directory = await scratch(t);
    const marker = join(directory, "spawned");
    const node = join(directory, "node");
    await writeFile(node, `#!/bin/sh\nprintf spawned > "${marker}"\nexit 1\n`, { mode: 0o755 });
    const run = await drive([
        "http://127.0.0.1:9/", "--mode", "ios", "--download-browser",
    ], { env: { ...process.env, DEVICE_LAB_NODE_BIN: node } });
    assert.equal(run.code, 2);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /--download-browser applies only to emulation; iOS needs no Chromium/);
    await assert.rejects(stat(marker), { code: "ENOENT" });
    assert.ok(run.elapsed < 3000, `spawned before rejecting: ${run.elapsed} ms`);
});

test("rejects bad URLs, settings and actions before spawning", { timeout: 90000 }, async () => {
    const target = "http://127.0.0.1:9/";
    const cases = [
        { args: [], message: /one http or https URL/ },
        { args: ["ftp://example.com/"], message: /http or https/ },
        { args: ["file:///etc/hosts"], message: /http or https/ },
        { args: ["http://user:secret@127.0.0.1:9/"], message: /credentials/ },
        { args: [target, "--mode", "fast"], message: /Unknown mode "fast"/ },
        { args: [target, "--device", "watch"], message: /Unknown device "watch"/ },
        { args: [target, "--cpu", "2"], message: /CPU must be 1, 4 or 6/ },
        { args: [target, "--network", "3g"], message: /Network must be native or 4g/ },
        { args: [target, "--bogus", "x"], message: /Unknown option --bogus/ },
        { args: [target, "--action", "nope"], message: /not JSON/ },
        { args: [target, "--action", '{"tap":{"x":10}}'], message: /tap needs numeric x and y/ },
        { args: [target, "--action", '{"tap":{"x":-1,"y":12}}'], message: /inside the 375x812 viewport/ },
        { args: [target, "--action", '{"tap":{"x":375,"y":12}}'], message: /inside the 375x812 viewport/ },
        { args: [target, "--action", '{"scroll":{"dy":20000}}'], message: /scroll needs a dy/ },
        { args: [target, "--action", '{"wait":{"ms":1.5}}'], message: /wait needs whole ms/ },
        { args: [target, "--action", '{"key":{"key":""}}'], message: /key needs a name/ },
        { args: [target, "--action", '{"screenshot":{"x":1}}'], message: /screenshot takes no fields/ },
        { args: [target, "--action", '{"hover":{}}'], message: /Unknown action "hover"/ },
        { args: [target, "--action", '{"button":{}}'], message: /button needs a hardware button name/ },
        { args: [target, "--action", '{"button":{"name":"mute","x":1}}'], message: /button takes only name/ },
        { args: [target, "--action", '{"show":{}}'], message: /show opens Apple Simulator/ },
        { args: [target, "--simulator", "123e4567-e89b-42d3-a456-426614174000"], message: /--simulator requires --mode ios/ },
        { args: [target, "--mode", "ios", "--device", "pro"], message: /Use --simulator <udid>/ },
        { args: [target, "--mode", "ios", "--cpu", "4"], message: /iOS mode uses full speed/ },
        { args: [target, "--mode", "ios", "--landscape"], message: /iOS mode uses full speed/ },
        { args: [target, "--mode", "ios", "--simulator", "not-a-udid"], message: /Invalid Simulator UDID/ },
    ];
    for (const item of cases) {
        const run = await drive(item.args);
        const label = item.args.join(" ");
        assert.notEqual(run.code, 0, label);
        assert.equal(run.stdout, "", label);
        assert.match(run.stderr.trim(), item.message, label);
    }

    // Navigation, benchmarks and throttling never travel to iOS mode, and the
    // refusal must happen before a companion is even spawned. Taps, typing and
    // scrolling do, because the pane now drives the Simulator itself.
    for (const [action, message] of [
        [{ back: {} }, /so back needs --mode emulate/],
        [{ reload: {} }, /so reload needs --mode emulate/],
        [{ benchmark: {} }, /Benchmarks and throttling need Device emulation/],
    ]) {
        const run = await drive([target, "--mode", "ios", "--action", JSON.stringify(action)]);
        assert.notEqual(run.code, 0, JSON.stringify(action));
        assert.equal(run.stdout, "");
        assert.match(run.stderr, message);
        assert.ok(run.elapsed < 3000, `spawned before rejecting: ${run.elapsed} ms`);
    }
});

test("missing Chromium refuses emulation without download approval", { timeout: 30000 }, async t => {
    const directory = await scratch(t);
    const cli = join(directory, "installer.cjs");
    const log = join(directory, "installer.log");
    await writeFile(cli, "require(\"node:fs\").writeFileSync(process.env.DEVICE_LAB_INSTALL_LOG, \"unexpected\");\n");
    const run = await drive(["http://127.0.0.1:9/"], {
        env: browserEnv(directory, cli, log),
    });
    assert.equal(run.code, 1);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /Chromium is not installed for Device emulation/);
    assert.match(run.stderr, /--download-browser/);
    assert.match(run.stderr, /only after explicit approval/);
    await assert.rejects(stat(log), { code: "ENOENT" }, "the installer must not run without the flag");
});

test("approved Chromium installation polls a fake installer before emulation", { timeout: 90000 }, async t => {
    const directory = await scratch(t);
    const cli = join(directory, "installer.cjs");
    const log = join(directory, "installer.log");
    // Wrap the browser already installed for this suite; never invoke Playwright's installer.
    await writeFile(cli, String.raw`
const { writeFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const rootRequire = createRequire(process.cwd() + "/package.json");
const playwrightCore = rootRequire("playwright-core/lib/coreBundle");
setTimeout(() => {
    const real = playwrightCore.registry.registry.findExecutable("chromium-headless-shell").executablePath();
    const quoted = "'" + real.replaceAll("'", "'\\''") + "'";
    writeFileSync(process.env.DEVICE_LAB_CHROMIUM_EXECUTABLE,
        "#!/bin/sh\nexec " + quoted + " \"$@\"\n", { mode: 0o755 });
    writeFileSync(process.env.DEVICE_LAB_INSTALL_LOG, JSON.stringify(process.argv.slice(2)));
}, 600);
`);
    const env = browserEnv(directory, cli, log);
    const url = await fixture(t);
    const run = await drive([url, "--download-browser"], { env });
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stderr, "");
    const report = JSON.parse(run.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.mode, "emulate");
    assert.deepEqual([report.width, report.height], [375, 812]);
    assert.deepEqual(report.results, []);
    assert.equal(report.frame.url, url);
    assert.deepEqual(JSON.parse(await readFile(log, "utf8")), ["install", "--only-shell", "chromium"]);

    const installedLog = await readFile(log, "utf8");
    const installed = await drive([url, "--download-browser"], { env });
    assert.equal(installed.code, 0, installed.stderr);
    assert.equal(await readFile(log, "utf8"), installedLog, "an installed browser must not be downloaded again");
});

test("companion shutdown cancels an approved in-flight browser install", { timeout: 30000 }, async t => {
    const directory = await scratch(t);
    const cli = join(directory, "installer.cjs");
    const started = join(directory, "started");
    const cancelled = join(directory, "cancelled");
    await writeFile(cli, String.raw`
const { writeFileSync } = require("node:fs");
writeFileSync(process.env.DEVICE_LAB_INSTALL_LOG, "started");
const cancel = signal => {
    writeFileSync(process.env.DEVICE_LAB_CANCEL_LOG, signal);
    process.exit(0);
};
process.on("SIGTERM", () => cancel("SIGTERM"));
process.on("SIGINT", () => cancel("SIGINT"));
setInterval(() => {}, 1000);
`);
    const tag = `device-lab-drive-cancel-${randomUUID()}`;
    const env = {
        ...browserEnv(directory, cli, started),
        DEVICE_LAB_CANCEL_LOG: cancelled,
        DEVICE_LAB_TEST_TAG: tag,
    };
    const child = spawn(process.execPath, [join(here, "drive.js"), "http://127.0.0.1:9/", "--download-browser"], {
        cwd: here, env, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const exited = once(child, "exit");
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        for (const pid of await tagged(tag)) {
            try { process.kill(pid, "SIGKILL"); } catch {}
        }
    });

    await waitForFile(started);
    child.kill("SIGTERM");
    let timer;
    const expired = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("driver did not exit after SIGTERM")), 10000);
    });
    let code;
    let signal;
    try {
        [code, signal] = await Promise.race([exited, expired]);
    } finally {
        clearTimeout(timer);
    }
    assert.equal(code, 143, stderr);
    assert.equal(signal, null);
    assert.equal(stdout, "");
    await waitForFile(cancelled);
    assert.equal(await readFile(cancelled, "utf8"), "SIGTERM");
    let leftovers = await tagged(tag);
    for (let attempt = 0; leftovers.length && attempt < 50; attempt++) {
        await pause(100);
        leftovers = await tagged(tag);
    }
    assert.deepEqual(leftovers, [], "shutdown should reap the companion and installer");
});
