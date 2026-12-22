import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import playwrightCore from "playwright-core/lib/coreBundle";
import { createJobStore } from "./jobs.js";
import { progressStream } from "./progress.js";
import { nodeBin, packageRoot } from "./runtime.js";

const maximum = 32 * 1024 * 1024;

function execute(file, args, { timeout = 20000, signal, label = file, progress, phase = "downloading", ...options } = {}) {
    return new Promise((resolve, reject) => {
        const stream = progress ? progressStream(progress, phase) : null;
        const child = execFile(file, args, { timeout, maxBuffer: maximum, encoding: "utf8", signal, ...options }, (error, stdout, stderr) => {
            stream?.end();
            if (!error) return resolve(stdout);
            if (signal?.aborted)
                return reject(signal.reason instanceof Error ? signal.reason : Error("Chromium installation cancelled."));
            const detail = String(stderr).trim().split("\n")[0] || error.message;
            const reason = error.killed ? `${label} timed out after ${timeout} ms.` : `${label} failed: ${detail}`;
            reject(Error(reason));
        });
        if (stream) {
            child.stdout.on("data", stream.push);
            child.stderr.on("data", stream.push);
        }
    });
}

const require = createRequire(import.meta.url);
const playwrightCoreRoot = dirname(dirname(require.resolve("playwright-core/lib/coreBundle")));

export function playwrightCli(resolve = id => require.resolve(id)) {
    return join(dirname(resolve("playwright/package.json")), "cli.js");
}

export function headlessShell() {
    if (process.env.DEVICE_LAB_CHROMIUM_EXECUTABLE) return process.env.DEVICE_LAB_CHROMIUM_EXECUTABLE;
    // Public executablePath() targets full Chromium; default headless launch uses this pinned registry entry.
    const executable = playwrightCore.registry.registry.findExecutable("chromium-headless-shell").executablePath();
    const configured = process.env.PLAYWRIGHT_BROWSERS_PATH;
    if (configured && configured !== "0") return executable;
    // RPC status runs in OpenCode's process, which may not have the companion's
    // PLAYWRIGHT_BROWSERS_PATH=0. Resolve the same package-local registry in both.
    return join(playwrightCoreRoot, ".local-browsers", relative(playwrightCore.registry.registryDirectory, executable));
}

export async function browserStatus({ check = stat, executable = headlessShell } = {}) {
    try {
        await check(executable());
        return { installed: true };
    } catch (error) {
        if (error.code === "ENOENT") return { installed: false };
        throw error;
    }
}

export async function downloadBrowser({
    download = false,
    progress = () => {},
    signal,
    run = execute,
    status = browserStatus,
    root = packageRoot,
    node = nodeBin,
    cli = process.env.DEVICE_LAB_PLAYWRIGHT_CLI,
    resolveCli = playwrightCli,
    checkCli = stat,
} = {}) {
    if (download !== true) throw Error("Explicit Chromium download approval is required.");
    progress({ phase: "checking" });
    if ((await status()).installed) {
        progress({ phase: "ready", percent: 100 });
        return { installed: true, already: true };
    }
    const executable = cli || resolveCli();
    await checkCli(executable);
    progress({ phase: "downloading" });
    await run(node, [executable, "install", "--only-shell", "chromium"], {
        cwd: root,
        env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || "0" },
        signal,
        progress,
        phase: "downloading",
        timeout: 30 * 60 * 1000,
        label: "Chromium download",
    });
    progress({ phase: "verifying" });
    const installed = await status();
    if (!installed.installed) throw Error("Chromium installer finished but the headless shell is unavailable.");
    progress({ phase: "ready", percent: 100 });
    return installed;
}

const browserJobs = createJobStore("browser", downloadBrowser, "Chromium installation");

export function startBrowserInstall(options = {}) {
    if (options.download !== true) throw Error("Explicit Chromium download approval is required.");
    return browserJobs.start(options);
}

export function browserInstall(id) {
    return browserJobs.get(id);
}

export function cancelBrowserInstall(id) {
    return browserJobs.cancel(id);
}

export function stopBrowserInstalls() {
    return browserJobs.stop();
}

export function waitForBrowserInstall(id, options) {
    return browserJobs.wait(id, options);
}
