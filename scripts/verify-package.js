#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, openSync } from "node:fs";
import {
    access,
    appendFile,
    cp,
    lstat,
    mkdir,
    mkdtemp,
    readFile,
    readdir,
    readlink,
    realpath,
    rm,
    writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));
const scratchRoot = join(tmpdir(), "device-lab-package");
const usage = 'Usage: node scripts/verify-package.js "$(command -v opencode)"';
const methods = [
    "browserStatus",
    "installBrowser",
    "agentInstallBrowser",
    "browserInstall",
    "cancelBrowserInstall",
    "simulators",
    "installSimulator",
    "agentInstallSimulator",
    "simulatorInstall",
    "cancelSimulatorInstall",
    "selectSimulator",
    "companionStart",
    "companionStop",
];
const lifecycleScripts = ["build", "install", "postinstall", "preinstall", "prepare", "prepack", "postpack"];
const excludedDirectories = new Set([
    ".git",
    ".results",
    ".simulator-id",
    "__pycache__",
    "node_modules",
    "coverage",
    "playwright-report",
    "test-results",
]);
const state = {
    runDir: "",
    artifacts: "",
    logs: "",
    work: "",
    env: null,
    opencode: "",
    manifest: null,
    sourceHashes: null,
    records: new Set(),
    server: null,
    apiOrigin: "",
    password: "",
    apiSequence: 0,
    fixture: null,
    denyProxy: null,
    denyRequests: [],
    companionOrigin: "",
    sessionId: "",
    chromiumSource: "",
    chromiumTarget: "",
    chromiumWrapper: "",
    installerLog: "",
    simctlLog: "",
    forbiddenLog: "",
    installerAllow: "",
    calledMethods: new Set(),
    evidence: [],
};
let interrupted = 0;

const pause = ms => new Promise(resolvePause => setTimeout(resolvePause, ms));
const oneLine = (value, limit = 1200) => String(value).replace(/\s+/g, " ").trim().slice(0, limit);
const shellQuote = value => `'${String(value).replaceAll("'", `'"'"'`)}'`;
const inside = (parent, candidate) => candidate === parent || candidate.startsWith(parent + sep);

function excluded(relativePath) {
    if (!relativePath) return false;
    const parts = relativePath.split(sep);
    const base = parts.at(-1);
    return parts.some(part => excludedDirectories.has(part))
        || base === ".DS_Store"
        || base === ".simulator-id"
        || /\.(?:pyc|pyo|log|tmp|tgz)$/i.test(base);
}

async function pathExists(path) {
    try {
        await access(path);
        return true;
    } catch {
        return false;
    }
}

async function saveJson(name, value) {
    const path = join(state.artifacts, `${name}.json`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function log(message) {
    if (!state.logs) return;
    await mkdir(state.logs, { recursive: true });
    await appendFile(join(state.logs, "verification.log"), `${new Date().toISOString()} ${message}\n`);
}

async function evidence(message) {
    state.evidence.push(message);
    console.log(`ok ${message}`);
    await log(message);
}

function checkpoint() {
    if (interrupted) throw Error(`interrupted by signal ${interrupted === 130 ? "SIGINT" : "SIGTERM"}`);
}

async function logTail(name, limit = 2400) {
    try {
        const text = await readFile(join(state.logs, `${name}.log`), "utf8");
        return text.trim().slice(-limit);
    } catch {
        return "no log output";
    }
}

function spawnLogged(name, args, { cwd, env = state.env } = {}) {
    const logPath = join(state.logs, `${name}.log`);
    const descriptor = openSync(logPath, "w");
    let child;
    try {
        child = spawn(args[0], args.slice(1), {
            cwd,
            env,
            detached: true,
            stdio: ["ignore", descriptor, descriptor],
        });
    } finally {
        closeSync(descriptor);
    }
    const record = { name, args, child, cwd, logPath, exited: false, code: null, signal: null, error: null };
    record.promise = new Promise(resolveRecord => {
        child.once("error", error => { record.error = error; });
        child.once("close", (code, signal) => {
            record.exited = true;
            record.code = code;
            record.signal = signal;
            state.records.delete(record);
            resolveRecord(record);
        });
    });
    state.records.add(record);
    saveJson(`commands/${name}`, { args, cwd, pid: child.pid }).catch(() => {});
    return record;
}

async function stopRecord(record, signal = "SIGTERM") {
    if (!record || record.exited) return record;
    try {
        if (record.child.pid) process.kill(-record.child.pid, signal);
    } catch (error) {
        if (error.code !== "ESRCH") throw error;
    }
    const expired = Symbol("expired");
    let timer;
    const timeout = new Promise(resolveTimeout => { timer = setTimeout(() => resolveTimeout(expired), 5000); });
    const result = await Promise.race([record.promise, timeout]);
    clearTimeout(timer);
    if (result === expired && !record.exited) {
        try { process.kill(-record.child.pid, "SIGKILL"); } catch {}
        await record.promise;
    }
    return record;
}

async function runLogged(name, args, options = {}) {
    const record = spawnLogged(name, args, options);
    const timeout = options.timeout ?? 120000;
    const expired = Symbol("expired");
    let timer;
    const expiredPromise = new Promise(resolveTimeout => { timer = setTimeout(() => resolveTimeout(expired), timeout); });
    const result = await Promise.race([record.promise, expiredPromise]);
    clearTimeout(timer);
    if (result === expired) {
        await stopRecord(record, "SIGTERM");
        throw Error(`${name} timed out after ${timeout} ms: ${oneLine(await logTail(name))}`);
    }
    checkpoint();
    const output = await logTail(name, 1000000);
    if (record.error || record.code !== 0) {
        throw Error(`${name} failed (${record.error?.message || `exit ${record.code ?? record.signal}`}): ${oneLine(output)}`);
    }
    return output;
}

async function sourceHashes(root) {
    const hashes = {};
    async function walk(directory) {
        const entries = await readdir(directory, { withFileTypes: true });
        for (const entry of entries) {
            const absolute = join(directory, entry.name);
            const rel = relative(root, absolute);
            if (excluded(rel)) continue;
            if (entry.isDirectory()) {
                await walk(absolute);
            } else if (entry.isSymbolicLink()) {
                hashes[rel] = `symlink:${await readlink(absolute)}`;
            } else if (entry.isFile()) {
                hashes[rel] = createHash("sha256").update(await readFile(absolute)).digest("hex");
            }
        }
    }
    await walk(root);
    return Object.fromEntries(Object.entries(hashes).sort(([a], [b]) => a.localeCompare(b)));
}

function checkManifest(manifest) {
    assert.equal(manifest.name, "opencode-device-lab");
    assert.equal(manifest.version, "0.5.0");
    assert.deepEqual(manifest.exports, {
        ".": "./index.js",
        "./rpc": "./rpc.js",
        "./gui-experimental": "./rune/plugin.toml",
    });
    const scripts = manifest.scripts ?? {};
    const present = lifecycleScripts.filter(name => Object.hasOwn(scripts, name));
    assert.deepEqual(present, [], `lifecycle installer scripts are forbidden: ${present.join(", ")}`);
    assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0);
}

async function findChromium() {
    const require = createRequire(import.meta.url);
    const candidates = [];
    try {
        const { chromium } = await import("playwright");
        candidates.push(chromium.executablePath());
    } catch {}
    try {
        const coreBundle = require.resolve("playwright-core/lib/coreBundle");
        const playwrightCore = (await import(pathToFileURL(coreBundle).href)).default;
        const coreRoot = dirname(dirname(coreBundle));
        const executable = playwrightCore.registry.registry.findExecutable("chromium-headless-shell").executablePath();
        candidates.push(join(coreRoot, ".local-browsers", relative(playwrightCore.registry.registryDirectory, executable)));
        candidates.push(executable);
    } catch {}
    for (const candidate of [...new Set(candidates)]) {
        try {
            await access(candidate, constants.X_OK);
            const info = await lstat(candidate);
            if (info.isFile() || info.isSymbolicLink()) return await realpath(candidate);
        } catch {}
    }
    throw Error(`no existing executable Chromium found; refused to download one (candidates: ${candidates.join(", ")})`);
}

async function writeFakes() {
    const fakeBin = join(state.runDir, "fake-bin");
    await mkdir(fakeBin, { recursive: true });
    state.installerLog = join(state.runDir, "fake-installer.jsonl");
    state.simctlLog = join(state.runDir, "simctl-calls.log");
    state.forbiddenLog = join(state.runDir, "forbidden-installer-calls.log");
    state.installerAllow = join(state.runDir, "fake-installer-allow");
    state.chromiumTarget = join(state.runDir, "chromium-headless-shell");
    state.chromiumWrapper = join(state.runDir, "chromium-headless-shell-wrapper.sh");
    const fakeInstaller = join(state.runDir, "fake-playwright-cli.mjs");
    const fakeXcrun = join(fakeBin, "xcrun");
    const wrapperSource = `#!/bin/sh\nexec ${shellQuote(state.chromiumSource)} "$@"\n`;

    await writeFile(fakeInstaller, `import { access, appendFile, mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
const log = process.env.DEVICE_LAB_FAKE_INSTALLER_LOG;
const allow = process.env.DEVICE_LAB_FAKE_INSTALLER_ALLOW;
const record = async event => appendFile(log, JSON.stringify({ event, args: process.argv.slice(2), pid: process.pid, ...event }) + "\\n");
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
await record({ event: "start" });
if (process.argv.slice(2).join(" ") !== "install --only-shell chromium") {
    await record({ event: "rejected-arguments" });
    process.exit(90);
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, async () => {
    await record({ event: signal.toLowerCase() });
    process.exit(143);
});
for (;;) {
    try { await access(allow); break; } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }
    await pause(50);
}
await mkdir(dirname(process.env.DEVICE_LAB_FAKE_CHROMIUM_WRAPPER), { recursive: true });
await mkdir(dirname(process.env.DEVICE_LAB_CHROMIUM_EXECUTABLE), { recursive: true });
await writeFile(process.env.DEVICE_LAB_FAKE_CHROMIUM_WRAPPER, ${JSON.stringify(wrapperSource)}, { mode: 0o755, flag: "wx" });
await symlink(process.env.DEVICE_LAB_FAKE_CHROMIUM_WRAPPER, process.env.DEVICE_LAB_CHROMIUM_EXECUTABLE, "file");
await record({ event: "symlinked", target: process.env.DEVICE_LAB_CHROMIUM_EXECUTABLE, wrapper: process.env.DEVICE_LAB_FAKE_CHROMIUM_WRAPPER, source: process.env.DEVICE_LAB_FAKE_CHROMIUM_SOURCE });
`, { mode: 0o755 });

    await writeFile(fakeXcrun, `#!/bin/sh
printf '%s\\n' "$*" >> "$DEVICE_LAB_SIMCTL_LOG"
if [ "$1" != "simctl" ]; then
    echo "unexpected xcrun arguments: $*" >&2
    exit 90
fi
shift
case "$*" in
    "list devices available --json") printf '%s\\n' '{"devices":{}}' ;;
    "list runtimes --json") printf '%s\\n' '{"runtimes":[]}' ;;
    "list devicetypes --json") printf '%s\\n' '{"devicetypes":[]}' ;;
    *) echo "unexpected simctl arguments: $*" >&2; exit 91 ;;
esac
`, { mode: 0o755 });

    for (const tool of ["playwright", "xcodebuild"]) {
        await writeFile(join(fakeBin, tool), `#!/bin/sh
printf '%s\\n' '${tool} '"$*" >> "$DEVICE_LAB_FORBIDDEN_LOG"
echo '${tool} installers are disabled by verify-package.js' >&2
exit 97
`, { mode: 0o755 });
    }

    Object.assign(state.env, {
        PATH: `${fakeBin}:${state.env.PATH || "/usr/bin:/bin"}`,
        DEVICE_LAB_NODE_BIN: process.execPath,
        DEVICE_LAB_PLAYWRIGHT_CLI: fakeInstaller,
        DEVICE_LAB_CHROMIUM_EXECUTABLE: state.chromiumTarget,
        DEVICE_LAB_FAKE_CHROMIUM_SOURCE: state.chromiumSource,
        DEVICE_LAB_FAKE_CHROMIUM_WRAPPER: state.chromiumWrapper,
        DEVICE_LAB_FAKE_INSTALLER_LOG: state.installerLog,
        DEVICE_LAB_FAKE_INSTALLER_ALLOW: state.installerAllow,
        DEVICE_LAB_XCRUN: fakeXcrun,
        DEVICE_LAB_SIMCTL_LOG: state.simctlLog,
        DEVICE_LAB_SIMULATOR_ID_FILE: join(state.runDir, "missing-simulator-id"),
        DEVICE_LAB_RESULTS: join(state.runDir, "results"),
        DEVICE_LAB_DOWNLOADS: join(state.runDir, "downloads"),
        DEVICE_LAB_FORBIDDEN_LOG: state.forbiddenLog,
        PLAYWRIGHT_BROWSERS_PATH: "0",
    });
}

async function prepareSource() {
    const source = join(state.runDir, "source");
    await cp(projectRoot, source, {
        recursive: true,
        dereference: false,
        verbatimSymlinks: true,
        filter: path => !excluded(relative(projectRoot, path)),
    });
    state.sourceHashes = await sourceHashes(projectRoot);
    assert.deepEqual(await sourceHashes(source), state.sourceHashes, "scratch copy differs from the current worktree");
    const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
    checkManifest(manifest);
    state.manifest = manifest;

    await runLogged("git-init", ["git", "-C", source, "init"], { timeout: 30000 });
    await runLogged("git-config-name", ["git", "-C", source, "config", "user.name", "Device Lab Package Gate"], { timeout: 30000 });
    await runLogged("git-config-email", ["git", "-C", source, "config", "user.email", "device-lab@localhost"], { timeout: 30000 });
    await runLogged("git-add", ["git", "-C", source, "add", "-A"], { timeout: 60000 });
    await runLogged("git-commit", ["git", "-C", source, "commit", "-m", "Verify current Device Lab worktree"], { timeout: 60000 });
    const commit = (await runLogged("git-revision", ["git", "-C", source, "rev-parse", "HEAD"], { timeout: 30000 })).trim();
    assert.match(commit, /^[a-f0-9]{40}$/);
    await saveJson("scratch-source", { source, commit, files: Object.keys(state.sourceHashes).length });
    await evidence(`scratch Git commit ${commit.slice(0, 12)} contains ${Object.keys(state.sourceHashes).length} current-worktree files`);
    return { source, commit };
}

async function installPackage(source, commit) {
    const specifier = `git+${pathToFileURL(source).href}#${commit}`;
    await saveJson("install-specifier", { specifier });
    const output = await runLogged("opencode-plugin-add", [state.opencode, "plugin", "add", specifier], {
        cwd: state.work,
        timeout: 300000,
    });
    await log(`plugin add: ${oneLine(output)}`);

    const npmRoot = join(state.runDir, "home", ".cache", "opencode", "npm");
    const entries = await readdir(npmRoot, { withFileTypes: true });
    const installations = [];
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const parent = join(npmRoot, entry.name);
        const generations = /^\d+$/.test(entry.name)
            ? [entry.name]
            : (await readdir(parent, { withFileTypes: true })).filter(item => item.isDirectory() && /^\d+$/.test(item.name)).map(item => item.name);
        for (const generation of generations) installations.push({ parent, generation: Number(generation) });
    }
    installations.sort((a, b) => b.generation - a.generation);
    let installedRoot;
    for (const installation of installations) {
        const candidate = join(installation.parent, String(installation.generation), "node_modules", ...state.manifest.name.split("/"));
        if (await pathExists(join(candidate, "package.json"))) {
            installedRoot = await realpath(candidate);
            break;
        }
    }
    assert.ok(installedRoot, `installed package not found under ${npmRoot}; plugin add output: ${oneLine(output)}`);
    assert.ok(inside(await realpath(state.runDir), installedRoot), "installed package escaped the scratch root");
    assert.ok(!inside(source, installedRoot), "plugin add used the scratch source directly instead of installing it");
    const installedManifest = JSON.parse(await readFile(join(installedRoot, "package.json"), "utf8"));
    checkManifest(installedManifest);
    for (const entry of state.manifest.files) {
        assert.ok(await pathExists(join(installedRoot, entry)), `installed package is missing ${entry}`);
    }
    const compareFiles = [
        "index.js", "rpc.js", "runtime.js", "companion.js", "server.js", "browser.js", "jobs.js",
        "rune/init.js", "rune/plugin.toml",
    ];
    for (const path of compareFiles) {
        assert.equal(await readFile(join(installedRoot, path), "utf8"), await readFile(join(source, path), "utf8"), `installed ${path} is stale`);
    }
    async function walk(directory) {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
            const absolute = join(directory, entry.name);
            const rel = relative(installedRoot, absolute);
            if (rel === "node_modules" || rel.startsWith(`node_modules${sep}`)) continue;
            assert.ok(!rel.startsWith(`scripts${sep}`) && rel !== "scripts", "test/verifier scripts leaked into the installed package");
            assert.ok(!rel.endsWith(".test.js") && !rel.endsWith(".test.py"), `test file leaked into installed package: ${rel}`);
            assert.ok(!excluded(rel), `generated file leaked into installed package: ${rel}`);
            if (entry.isDirectory()) await walk(absolute);
        }
    }
    await walk(installedRoot);
    await saveJson("installed-package", { root: installedRoot, version: installedManifest.version, compareFiles });
    await evidence(`installed ${installedManifest.name}@${installedManifest.version} from Git; exports/files match and no lifecycle installer or tests are packaged`);
    return installedRoot;
}

async function startDenyProxy() {
    const server = createServer((request, response) => {
        state.denyRequests.push(request.url || "");
        response.writeHead(502, { "content-type": "text/plain" });
        response.end("external network disabled by verify-package.js\n");
    });
    await new Promise((resolveListen, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolveListen);
    });
    state.denyProxy = server;
    const origin = `http://127.0.0.1:${server.address().port}`;
    Object.assign(state.env, {
        HTTP_PROXY: origin,
        HTTPS_PROXY: origin,
        ALL_PROXY: origin,
        http_proxy: origin,
        https_proxy: origin,
        all_proxy: origin,
        NO_PROXY: "127.0.0.1,localhost,::1",
        no_proxy: "127.0.0.1,localhost,::1",
    });
}

async function startOpenCode() {
    state.server = spawnLogged("opencode-serve", [state.opencode, "serve", "--hostname", "127.0.0.1", "--port", "0"], {
        cwd: state.work,
        timeout: 0,
    });
    const deadline = Date.now() + 45000;
    let lastError = "no listening address";
    while (Date.now() < deadline) {
        checkpoint();
        if (state.server.exited) throw Error(`opencode serve exited (${state.server.code ?? state.server.signal}): ${oneLine(await logTail("opencode-serve"))}`);
        const text = await readFile(join(state.logs, "opencode-serve.log"), "utf8").catch(() => "");
        const match = /server listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(text);
        if (match) {
            state.apiOrigin = `http://127.0.0.1:${match[1]}`;
            try {
                const result = await api("server-info", "GET", "/api/info", { location: false, timeout: 2000 });
                if (result.status === 200) {
                    await evidence("isolated OpenCode API is ready with fresh HOME/XDG/config/data/cache/state roots");
                    return;
                }
                lastError = `API info returned ${result.status}`;
            } catch (error) {
                lastError = error.message;
            }
        }
        await pause(250);
    }
    throw Error(`opencode serve did not become ready: ${lastError}; ${oneLine(await logTail("opencode-serve"))}`);
}

async function api(name, method, path, { body, location = true, timeout = 15000, expected } = {}) {
    checkpoint();
    const url = new URL(path, state.apiOrigin);
    if (location) url.searchParams.set("location[directory]", state.work);
    const sequence = ++state.apiSequence;
    let status = 0;
    let responseBody;
    let networkError;
    try {
        const response = await fetch(url, {
            method,
            headers: {
                authorization: `Basic ${Buffer.from(`opencode:${state.password}`).toString("base64")}`,
                ...(body !== undefined ? { "content-type": "application/json" } : {}),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(timeout),
            redirect: "error",
        });
        status = response.status;
        const text = await response.text();
        try { responseBody = text ? JSON.parse(text) : null; } catch { responseBody = { raw: text }; }
    } catch (error) {
        networkError = error.message;
        responseBody = { error: error.message };
    }
    await saveJson(`api/${String(sequence).padStart(3, "0")}-${name.replace(/[^a-z0-9_.-]/gi, "-")}`, {
        request: { method, path: `${url.pathname}${url.search}`, body },
        status,
        response: responseBody,
        ...(networkError ? { networkError } : {}),
    });
    if (networkError) throw Error(`${name}: ${networkError}`);
    if (expected !== undefined) {
        const accepted = Array.isArray(expected) ? expected : [expected];
        assert.ok(accepted.includes(status), `${name}: expected HTTP ${accepted.join("/")}, got ${status}: ${oneLine(JSON.stringify(responseBody))}`);
    }
    checkpoint();
    return { status, body: responseBody };
}

async function rpc(method, input = {}, expected = 200) {
    state.calledMethods.add(method);
    const result = await api(`rpc-${method}`, "POST", `/api/rpc/device-lab/${encodeURIComponent(method)}`, {
        body: { input }, expected, timeout: method === "companionStart" ? 90000 : 20000,
    });
    return result;
}

function rpcOutput(result) {
    assert.equal(result.status, 200, oneLine(JSON.stringify(result.body)));
    if (result.body && typeof result.body === "object" && Object.hasOwn(result.body, "output")) return result.body.output;
    if (result.body?.data && typeof result.body.data === "object" && Object.hasOwn(result.body.data, "output")) return result.body.data.output;
    throw Error(`RPC response has no output: ${oneLine(JSON.stringify(result.body))}`);
}

async function createSession() {
    const result = await api("session-create", "POST", "/api/session", {
        body: { location: { directory: state.work } }, expected: 200,
    });
    const info = result.body?.data ?? result.body;
    assert.equal(typeof info?.id, "string");
    state.sessionId = info.id;
}

async function checkRegistration(installedRoot) {
    let plugins = [];
    const plugin = await waitFor("device-lab plugin registration", async () => {
        const listed = await api("plugin-list", "GET", "/api/plugin", { expected: 200 });
        plugins = listed.body?.data;
        assert.ok(Array.isArray(plugins), `plugin list has no data array: ${oneLine(JSON.stringify(listed.body))}`);
        return plugins.find(item => item.id === "device-lab");
    }, 45000);
    assert.ok(plugin, `device-lab is absent from active plugins: ${oneLine(JSON.stringify(plugins))}`);
    assert.equal(plugin.state?.status, "active", plugin.state?.error || "plugin is not active");
    assert.equal(plugin.source?.type, "package");
    assert.equal(plugin.features?.server, true);
    assert.equal(plugin.features?.rpc, true);
    assert.equal(plugin.features?.gui, true);
    const config = await api("effective-config", "GET", "/api/config", { expected: 200 });
    assert.ok(Array.isArray(config.body));
    const documents = config.body.filter(entry => entry.type === "document");
    for (const document of documents) {
        if (document.path) assert.ok(inside(state.runDir, document.path), `production config document was discovered: ${document.path}`);
    }
    const configured = documents.flatMap(document => document.info?.plugins ?? []);
    assert.ok(configured.includes(plugin.source.target), "the scratch package specifier is absent from effective config");
    await evidence("server plugin is active from the scratch package with server, RPC, and GUI features; config sources are scratch-local");

    const gui = await api("plugin-gui", "GET", "/api/plugin/gui?id=device-lab&include=files", { expected: 200 });
    const bundle = gui.body?.data;
    assert.equal(typeof bundle?.revision, "string");
    assert.ok(bundle.revision.length > 0);
    assert.equal(await realpath(bundle.directory), await realpath(join(installedRoot, "rune")));
    assert.equal(bundle.manifest, join(bundle.directory, "plugin.toml"));
    assert.ok(Array.isArray(bundle.files));
    const files = new Map(bundle.files.map(file => [file.path, file.content]));
    assert.ok(files.has("plugin.toml") && files.has("init.js"), `GUI files are incomplete: ${[...files.keys()].join(", ")}`);
    for (const [path, content] of files) {
        assert.ok(!path.startsWith("/") && !path.split("/").includes(".."));
        assert.equal(content, await readFile(join(installedRoot, "rune", path), "utf8"), `GUI served stale ${path}`);
    }
    assert.match(files.get("plugin.toml"), /id = "device-lab"/);
    assert.match(files.get("plugin.toml"), /contract = "1\.22"/);
    assert.match(files.get("plugin.toml"), /capabilities = \["embeds", "process", "server-rpc"\]/);
    assert.match(files.get("init.js"), /Server\.RpcAsync\("device-lab"/);
    assert.match(files.get("init.js"), /name: "device_lab_open"/);
    assert.match(files.get("init.js"), /name: "device_lab_action"/);
    assert.match(files.get("init.js"), /"setup_chromium"/);
    assert.match(files.get("init.js"), /ui\.progressBar/);
    assert.match(files.get("init.js"), /context\.targetSessionId \|\| context\.sessionId/);
    await saveJson("gui-registration", { directory: bundle.directory, manifest: bundle.manifest, revision: bundle.revision, files: [...files.keys()] });
    await evidence(`GUI export is registered as device-lab contract 1.22 with both agent MCP tools; manifest and init.js match the installed package (${files.size} files)`);
    await createSession();
}

async function installerEvents() {
    try {
        const text = await readFile(state.installerLog, "utf8");
        return text.split("\n").filter(Boolean).map(line => JSON.parse(line));
    } catch (error) {
        if (error.code === "ENOENT") return [];
        throw error;
    }
}

async function waitFor(description, predicate, timeout = 30000) {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
        checkpoint();
        last = await predicate();
        if (last) return last;
        await pause(100);
    }
    throw Error(`timed out waiting for ${description}; last value: ${oneLine(JSON.stringify(last))}`);
}

async function checkRpcAndBrowserJobs() {
    const initial = rpcOutput(await rpc("browserStatus", {}));
    assert.deepEqual(initial, { installed: false });
    await rpc("installBrowser", {}, 400);
    await rpc("installBrowser", { download: false }, 400);
    await rpc("agentInstallBrowser", {}, 400);
    assert.equal((await installerEvents()).length, 0, "rejected browser setup invoked the installer");
    assert.equal(await pathExists(state.chromiumTarget), false);
    assert.equal(await pathExists(state.chromiumWrapper), false);
    await evidence("browser setup without approval is rejected before any installer call");

    const inventory = rpcOutput(await rpc("simulators", {}));
    assert.deepEqual(inventory, { configured: null, devices: [], deviceTypes: [] });
    const beforeInvalid = await readFile(state.simctlLog, "utf8");
    await rpc("installSimulator", {}, 400);
    await rpc("agentInstallSimulator", {}, 400);
    await rpc("selectSimulator", {}, 400);
    const missingInstall = await rpc("simulatorInstall", { id: "missing-package-gate-job" }, 400);
    const missingCancel = await rpc("cancelSimulatorInstall", { id: "missing-package-gate-job" }, 400);
    assert.equal(missingInstall.body?.type, "job-not-found");
    assert.equal(missingCancel.body?.type, "job-not-found");
    assert.equal(await readFile(state.simctlLog, "utf8"), beforeInvalid, "invalid Simulator RPCs reached xcrun");
    await evidence("all Simulator RPC routes are registered; inventory is fake/read-only and invalid setup makes no Simulator changes");

    const agentInstall = rpcOutput(await rpc("agentInstallSimulator", {
        sessionId: state.sessionId,
        agent: "lead",
        deviceType: "com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro",
        download: false,
    }));
    assert.equal(agentInstall.state, "running");
    assert.equal(typeof agentInstall.id, "string");
    const agentError = await waitFor("agent Simulator job without download", async () => {
        const view = rpcOutput(await rpc("simulatorInstall", { id: agentInstall.id }));
        return view.state === "error" ? view : null;
    });
    assert.equal(agentError.error, "Unknown iOS Simulator model. List the available models and choose one.");
    assert.equal(agentError.progress.phase, "error");
    const agentSimctlCalls = (await readFile(state.simctlLog, "utf8")).slice(beforeInvalid.length).split("\n").filter(Boolean).sort();
    assert.deepEqual(agentSimctlCalls, [
        "simctl list devices available --json",
        "simctl list devicetypes --json",
        "simctl list runtimes --json",
    ]);
    assert.equal(await pathExists(state.forbiddenLog), false, "agent Simulator setup without download invoked an installer");
    await evidence(`agent Simulator job ${agentInstall.id.slice(0, 8)} needed no approval or download and polled to the empty-inventory error after read-only inventory calls`);

    const cancelled = rpcOutput(await rpc("installBrowser", { download: true }));
    assert.equal(cancelled.state, "running");
    assert.equal(typeof cancelled.id, "string");
    await waitFor("first fake installer start", async () => (await installerEvents()).filter(event => event.event === "start").length === 1);
    assert.equal(rpcOutput(await rpc("browserInstall", { id: cancelled.id })).state, "running");
    await rpc("cancelBrowserInstall", { id: cancelled.id }, 200);
    const cancelledView = await waitFor("cancelled browser job", async () => {
        const view = rpcOutput(await rpc("browserInstall", { id: cancelled.id }));
        return view.state === "error" ? view : null;
    });
    assert.match(cancelledView.error, /cancelled/i);
    assert.equal(cancelledView.progress.phase, "error");
    await waitFor("fake installer SIGTERM", async () => (await installerEvents()).some(event => event.event === "sigterm"));
    assert.equal(await pathExists(state.chromiumTarget), false, "cancelled installer created Chromium");
    assert.equal(await pathExists(state.chromiumWrapper), false, "cancelled installer created a wrapper");
    await evidence(`browser job ${cancelled.id.slice(0, 8)} polled running, cancelled, and left no browser install`);

    const approved = rpcOutput(await rpc("installBrowser", { download: true }));
    assert.equal(approved.state, "running");
    await waitFor("second fake installer start", async () => (await installerEvents()).filter(event => event.event === "start").length === 2);
    assert.equal(rpcOutput(await rpc("browserInstall", { id: approved.id })).state, "running");
    await writeFile(state.installerAllow, "approved by the package gate\n");
    const ready = await waitFor("approved browser job", async () => {
        const view = rpcOutput(await rpc("browserInstall", { id: approved.id }));
        return view.state === "ready" ? view : null;
    }, 30000);
    assert.deepEqual(ready.browser, { installed: true });
    assert.deepEqual(ready.progress, { phase: "ready", percent: 100 });
    assert.deepEqual(rpcOutput(await rpc("browserStatus", {})), { installed: true });
    const wrapper = await lstat(state.chromiumWrapper);
    assert.ok(wrapper.isFile(), "fake installer did not write a wrapper file");
    assert.ok(wrapper.mode & 0o111, "fake installer wrapper is not executable");
    assert.equal(await readFile(state.chromiumWrapper, "utf8"), `#!/bin/sh\nexec ${shellQuote(state.chromiumSource)} "$@"\n`);
    assert.ok((await lstat(state.chromiumTarget)).isSymbolicLink());
    assert.equal(await readlink(state.chromiumTarget), state.chromiumWrapper);
    assert.equal(await realpath(state.chromiumTarget), await realpath(state.chromiumWrapper));
    const events = await installerEvents();
    const links = events.filter(event => event.event === "symlinked");
    assert.equal(links.length, 1);
    assert.equal(links[0].target, state.chromiumTarget);
    assert.equal(links[0].wrapper, state.chromiumWrapper);
    assert.equal(links[0].source, state.chromiumSource);
    for (const event of events.filter(event => event.event === "start")) {
        assert.deepEqual(event.args, ["install", "--only-shell", "chromium"]);
    }
    await evidence(`approved browser job ${approved.id.slice(0, 8)} polled running → ready; fake installer wrote an executable scratch wrapper and symlinked the isolated target`);
}

async function startFixture() {
    const server = createServer((request, response) => {
        if (request.url !== "/fixture") {
            response.writeHead(404).end();
            return;
        }
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        response.end("<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'><title>Package gate</title><main style='width:100%;height:100vh'>Device Lab installed-package fixture</main>");
    });
    await new Promise((resolveListen, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolveListen);
    });
    state.fixture = server;
    return `http://127.0.0.1:${server.address().port}/fixture`;
}

async function companionPost(name, body, expected = 200) {
    assert.ok(state.companionOrigin);
    const url = new URL("/api", state.companionOrigin);
    let status = 0;
    let responseBody;
    let networkError;
    try {
        const response = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json", origin: new URL(state.companionOrigin).origin },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(60000),
        });
        status = response.status;
        const text = await response.text();
        try { responseBody = text ? JSON.parse(text) : null; } catch { responseBody = { raw: text }; }
    } catch (error) {
        networkError = error.message;
        responseBody = { error: error.message };
    }
    await saveJson(`companion/${name}`, { request: body, status, response: responseBody, ...(networkError ? { networkError } : {}) });
    if (networkError) throw Error(`${name}: ${networkError}`);
    assert.equal(status, expected, `${name}: ${oneLine(JSON.stringify(responseBody))}`);
    return responseBody;
}

async function checkCompanion() {
    const started = rpcOutput(await rpc("companionStart", { sessionId: state.sessionId }));
    const origin = new URL(started.origin);
    assert.equal(origin.protocol, "http:");
    assert.equal(origin.hostname, "127.0.0.1");
    assert.ok(Number(origin.port) > 0);
    state.companionOrigin = started.origin;
    const fixtureUrl = await startFixture();
    const panel = randomUUID();
    const run = await companionPost("run-emulation", {
        action: "run", panel, url: fixtureUrl, mode: "emulate", device: "mini",
        cpu: 4, network: "4g", landscape: false,
    });
    assert.equal(run.mode, "emulate");
    assert.equal(run.width, 375);
    assert.equal(run.height, 812);
    assert.equal(typeof run.id, "string");
    const frame = await companionPost("frame-emulation", { action: "frame", id: run.id, image: false });
    assert.equal(frame.url, fixtureUrl);
    assert.equal(frame.overflow, 0);
    assert.equal(typeof frame.generation, "number");
    assert.equal(Object.hasOwn(frame, "image"), false);
    await evidence(`package-root companion launched real local Chromium; mini emulation returned 375×812 and a loopback frame with CPU 4 / 4G requested`);

    assert.deepEqual(rpcOutput(await rpc("companionStop", { sessionId: state.sessionId })), {});
    await waitFor("companion listener shutdown", async () => {
        try {
            await fetch(state.companionOrigin, { signal: AbortSignal.timeout(500) });
            return false;
        } catch {
            return true;
        }
    }, 10000);
    state.companionOrigin = "";
    await evidence("companionStop closed the package-root companion listener");
}

async function finalSafetyChecks() {
    assert.deepEqual([...state.calledMethods].sort(), [...methods].sort(), "not every public RPC method was exercised");
    const simctl = await readFile(state.simctlLog, "utf8");
    const allowed = new Set([
        "simctl list devices available --json",
        "simctl list runtimes --json",
        "simctl list devicetypes --json",
    ]);
    const calls = simctl.split("\n").filter(Boolean);
    assert.ok(calls.length >= 3);
    for (const call of calls) assert.ok(allowed.has(call), `forbidden Simulator operation: ${call}`);
    assert.equal(await pathExists(state.env.DEVICE_LAB_SIMULATOR_ID_FILE), false);
    assert.equal(await pathExists(state.forbiddenLog), false, "a real installer fake was invoked");
    assert.deepEqual(state.denyRequests, [], "a child attempted external proxy traffic");
    assert.deepEqual(await sourceHashes(projectRoot), state.sourceHashes, "verification changed the production worktree");
    await saveJson("safety", { rpcMethods: [...state.calledMethods].sort(), simctlCalls: calls, externalProxyRequests: state.denyRequests });
    await evidence(`all ${methods.length} RPC methods exercised; no real installer, external proxy request, Simulator mutation, or production-source change`);
}

async function stopOpenCode() {
    if (!state.server) return;
    const record = state.server;
    state.server = null;
    await stopRecord(record, "SIGTERM");
    assert.ok(record.exited, "OpenCode server did not exit");
}

async function closeServer(server) {
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise(resolveClose => server.close(resolveClose));
}

async function cleanup() {
    const errors = [];
    try { await stopOpenCode(); } catch (error) { errors.push(error); }
    for (const record of [...state.records]) {
        try { await stopRecord(record, "SIGTERM"); } catch (error) { errors.push(error); }
    }
    try { await closeServer(state.fixture); } catch (error) { errors.push(error); }
    state.fixture = null;
    try { await closeServer(state.denyProxy); } catch (error) { errors.push(error); }
    state.denyProxy = null;
    if (errors.length) throw AggregateError(errors, "cleanup failed");
}

async function verify() {
    assert.equal(process.platform, "darwin", "Device Lab packages target macOS");
    assert.ok(Number(process.versions.node.split(".")[0]) >= 20, "Node.js 20+ is required");
    await mkdir(scratchRoot, { recursive: true });
    state.runDir = await mkdtemp(join(scratchRoot, "device-lab-package-"));
    state.runDir = await realpath(state.runDir);
    assert.ok(inside(await realpath(scratchRoot), state.runDir));
    state.artifacts = join(state.runDir, "artifacts");
    state.logs = join(state.artifacts, "logs");
    state.work = join(state.runDir, "work");
    for (const path of [state.artifacts, state.logs, state.work, join(state.runDir, "home"), join(state.runDir, "tmp")]) {
        await mkdir(path, { recursive: true });
    }
    console.log(`scratch ${state.runDir}`);
    state.password = randomBytes(32).toString("base64url");
    state.env = { ...process.env };
    for (const key of Object.keys(state.env)) {
        if (/^(?:OPENCODE_|RUNE_|DEVICE_LAB_|PLAYWRIGHT_)/.test(key) || key.toLowerCase().startsWith("npm_config_")) delete state.env[key];
        if (/^(?:HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy)$/.test(key)) delete state.env[key];
    }
    Object.assign(state.env, {
        HOME: join(state.runDir, "home"),
        XDG_CONFIG_HOME: join(state.runDir, "home", ".config"),
        XDG_DATA_HOME: join(state.runDir, "home", ".local", "share"),
        XDG_CACHE_HOME: join(state.runDir, "home", ".cache"),
        XDG_STATE_HOME: join(state.runDir, "home", ".local", "state"),
        TMPDIR: join(state.runDir, "tmp"),
        OPENCODE_TEST_HOME: join(state.runDir, "home"),
        OPENCODE_CONFIG_DIR: join(state.runDir, "config"),
        OPENCODE_CONFIG_CONTENT: "{}",
        OPENCODE_SERVER_PASSWORD: state.password,
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_CONFIG_PROJECT_DISABLE: "1",
        OPENCODE_DISABLE_CLAUDE_CODE: "1",
        OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
        OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
        RUNE_DIRS_ROOT: join(state.runDir, "rune-profile"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ALLOW_PROTOCOL: "file",
        GIT_TERMINAL_PROMPT: "0",
        npm_config_ignore_scripts: "true",
        npm_config_audit: "false",
        npm_config_fund: "false",
        npm_config_update_notifier: "false",
    });
    await saveJson("roots", {
        runDir: state.runDir,
        home: state.env.HOME,
        config: state.env.OPENCODE_CONFIG_DIR,
        data: state.env.XDG_DATA_HOME,
        cache: state.env.XDG_CACHE_HOME,
        state: state.env.XDG_STATE_HOME,
        tmp: state.env.TMPDIR,
    });

    state.chromiumSource = await findChromium();
    await writeFakes();
    const { source, commit } = await prepareSource();
    const installedRoot = await installPackage(source, commit);
    const specifier = `git+${pathToFileURL(source).href}#${commit}`;
    Object.assign(state.env, {
        OPENCODE_CONFIG: join(state.runDir, "config", "opencode.json"),
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins: [specifier] }),
    });
    await startDenyProxy();
    await startOpenCode();
    await checkRegistration(installedRoot);
    await checkRpcAndBrowserJobs();
    await checkCompanion();
    await stopOpenCode();
    await finalSafetyChecks();
}

async function main() {
    let failure;
    try {
        await verify();
    } catch (error) {
        failure = error;
    }
    try {
        await cleanup();
    } catch (error) {
        failure ??= error;
        console.error(`cleanup: ${oneLine(error.stack || error.message)}`);
    }
    if (failure) {
        const code = interrupted || 1;
        console.error(`FAIL: ${oneLine(failure.stack || failure.message, 4000)}`);
        if (state.artifacts) {
            try { await saveJson("failure", { message: failure.message, stack: failure.stack, evidence: state.evidence }); } catch {}
            console.error(`Artifacts: ${state.artifacts}`);
            console.error(`Logs: ${state.logs}`);
        }
        await log(`FAIL: ${oneLine(failure.stack || failure.message, 4000)}`).catch(() => {});
        return code;
    }
    try {
        await rm(state.runDir, { recursive: true, force: true });
        console.log(`PASS installed-package gate; scratch cleaned: ${state.runDir}`);
        return 0;
    } catch (error) {
        console.error(`FAIL: scratch cleanup failed: ${oneLine(error.message)}`);
        console.error(`Artifacts: ${state.artifacts}`);
        console.error(`Logs: ${state.logs}`);
        return 1;
    }
}

if (process.argv.length !== 3 || !process.argv[2]) {
    console.error(usage);
    process.exitCode = 2;
} else if (process.argv[2] === "--help") {
    console.log(usage);
    console.log("Copies and commits the current worktree in scratch, installs with fresh OpenCode roots, and verifies server/GUI/RPC/companion behavior without browser or iOS downloads.");
} else {
    state.opencode = resolve(process.argv[2]);
    try {
        await access(state.opencode, constants.X_OK);
        for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
            process.once(signal, () => {
                interrupted = code;
                for (const record of [...state.records]) stopRecord(record, "SIGTERM").catch(() => {});
            });
        }
        process.exitCode = await main();
    } catch (error) {
        console.error(`FAIL: ${oneLine(error.message)}`);
        process.exitCode = 2;
    }
}
