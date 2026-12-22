import assert from "node:assert/strict";
import { access, chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const udid = "123e4567-e89b-42d3-a456-426614174000";
const simulatorBundle = "com.apple.iphonesimulator";
const deviceHubBundle = "com.apple.dt.Devices";
const notFoundMessage = "Apple's Simulator app was not found. Install Xcode, which includes Simulator.app, or set DEVICE_LAB_SIMULATOR_APP.";
let moduleSequence = 0;

function loadModule() {
    return import(`./simulator-app.js?test=${moduleSequence++}`);
}

async function scratch(t) {
    const directory = await mkdtemp(join(tmpdir(), "device-lab-simulator-app-test-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return directory;
}

async function makeApp(root, relative) {
    const path = join(root, relative);
    await mkdir(path, { recursive: true });
    return path;
}

async function fakeOpen(root) {
    const path = join(root, "fake-open.sh");
    const log = join(root, "open.log");
    const script = `#!/bin/sh
{
    printf 'CALL' >> "$DEVICE_LAB_TEST_LOG"
    for arg in "$@"; do
        printf '\\t%s' "$arg" >> "$DEVICE_LAB_TEST_LOG"
    done
    printf '\\n' >> "$DEVICE_LAB_TEST_LOG"
}
if [ "$1" = "-a" ]; then
    code="\${DEVICE_LAB_TEST_PATH_EXIT:-0}"
    detail="\${DEVICE_LAB_TEST_PATH_STDERR:-}"
elif [ "$1" = "-b" ] && [ "$2" = "com.apple.iphonesimulator" ]; then
    code="\${DEVICE_LAB_TEST_SIMULATOR_EXIT:-0}"
    detail="\${DEVICE_LAB_TEST_SIMULATOR_STDERR:-}"
elif [ "$1" = "-b" ] && [ "$2" = "com.apple.dt.Devices" ]; then
    code="\${DEVICE_LAB_TEST_DEVICES_EXIT:-0}"
    detail="\${DEVICE_LAB_TEST_DEVICES_STDERR:-}"
else
    code=0
    detail=""
fi
if [ -n "$detail" ]; then
    printf '%s\\n' "$detail" >&2
fi
exit "$code"
`;
    await writeFile(path, script, { mode: 0o755 });
    await chmod(path, 0o755);
    return { path, log };
}

function environment(open, developerDir, overrides = {}) {
    return {
        ...process.env,
        DEVICE_LAB_OPEN: open.path,
        DEVICE_LAB_SIMULATOR_APP: "",
        DEVICE_LAB_DEVELOPER_DIR: developerDir,
        DEVICE_LAB_TEST_LOG: open.log,
        ...overrides,
    };
}

function localFs(root) {
    return {
        listDir: async () => { throw Error("No Applications directory"); },
        exists: async path => {
            if (!path.startsWith(`${root}/`)) return false;
            try {
                await access(path);
                return true;
            } catch {
                return false;
            }
        },
    };
}

async function openCalls(log) {
    try {
        const contents = await readFile(log, "utf8");
        return contents.split("\n").filter(Boolean).map(line => line.split("\t").slice(1));
    } catch (error) {
        if (error.code === "ENOENT") return [];
        throw error;
    }
}

test("simulatorAppCandidates orders developer, system, and sorted Xcode bundle candidates", async () => {
    const { simulatorAppCandidates } = await loadModule();
    const developer = "/Xcode.app/Contents/Developer";
    const existing = new Set([
        "/Xcode.app/Contents/Developer/Applications/Simulator.app",
        "/Xcode.app/Contents/Applications/Simulator.app",
        "/Xcode.app/Contents/Applications/DeviceHub.app",
        "/Applications/Simulator.app",
        "/System/Applications/Simulator.app",
        "/Applications/Xcode-a.app/Contents/Developer/Applications/Simulator.app",
        "/Applications/Xcode-a.app/Contents/Applications/Simulator.app",
        "/Applications/Xcode-a.app/Contents/Applications/DeviceHub.app",
        "/Applications/Xcode-z.app/Contents/Applications/DeviceHub.app",
    ]);
    const runs = [];
    const candidates = await simulatorAppCandidates({
        env: {},
        run: async (file, args) => {
            runs.push({ file, args });
            return `${developer}\n`;
        },
        exists: async path => {
            if (existing.has(path)) return true;
            throw Error("ENOENT");
        },
        listDir: async path => {
            assert.equal(path, "/Applications");
            return ["Xcode-z.app", "Xcode-a.app", "Xcode.txt", "Other.app"];
        },
    });

    assert.deepEqual(runs, [{ file: "/usr/bin/xcode-select", args: ["-p"] }]);
    assert.deepEqual(candidates, [
        { path: "/Xcode.app/Contents/Developer/Applications/Simulator.app", bundle: simulatorBundle },
        { path: "/Xcode.app/Contents/Applications/Simulator.app", bundle: simulatorBundle },
        { path: "/Xcode.app/Contents/Applications/DeviceHub.app", bundle: deviceHubBundle },
        { path: "/Applications/Simulator.app", bundle: simulatorBundle },
        { path: "/System/Applications/Simulator.app", bundle: simulatorBundle },
        { path: "/Applications/Xcode-a.app/Contents/Developer/Applications/Simulator.app", bundle: simulatorBundle },
        { path: "/Applications/Xcode-a.app/Contents/Applications/Simulator.app", bundle: simulatorBundle },
        { path: "/Applications/Xcode-a.app/Contents/Applications/DeviceHub.app", bundle: deviceHubBundle },
        { path: "/Applications/Xcode-z.app/Contents/Applications/DeviceHub.app", bundle: deviceHubBundle },
    ]);
});

test("simulatorAppCandidates puts an existing override first and dedupes it", async () => {
    const { simulatorAppCandidates } = await loadModule();
    const override = "/Applications/Simulator.app";
    const candidates = await simulatorAppCandidates({
        env: { DEVICE_LAB_SIMULATOR_APP: override, DEVICE_LAB_DEVELOPER_DIR: "/Developer" },
        exists: async path => path === override,
        listDir: async () => { throw Error("EACCES"); },
        run: async () => { throw Error("unexpected process"); },
    });
    assert.deepEqual(candidates, [{ path: override, bundle: simulatorBundle }]);
});

test("showSimulator launches Simulator.app with the selected UDID", async t => {
    const root = await scratch(t);
    const open = await fakeOpen(root);
    const developer = join(root, "Xcode.app", "Contents", "Developer");
    const app = await makeApp(root, "Xcode.app/Contents/Developer/Applications/Simulator.app");
    const { showSimulator } = await loadModule();

    const result = await showSimulator(udid, {
        env: environment(open, developer),
        ...localFs(root),
    });

    assert.deepEqual(result, { path: app, bundle: simulatorBundle });
    assert.deepEqual(await openCalls(open.log), [
        ["-a", app, "--args", "-CurrentDeviceUDID", udid],
    ]);
});

test("showSimulator prefers the override and launches DeviceHub without UDID arguments", async t => {
    const root = await scratch(t);
    const open = await fakeOpen(root);
    const developer = join(root, "Xcode.app", "Contents", "Developer");
    const override = await makeApp(root, "Override/DeviceHub.app");
    await makeApp(root, "Xcode.app/Contents/Developer/Applications/Simulator.app");
    const { showSimulator } = await loadModule();

    const result = await showSimulator(udid, {
        env: environment(open, developer, { DEVICE_LAB_SIMULATOR_APP: override }),
        ...localFs(root),
    });

    assert.deepEqual(result, { path: override, bundle: deviceHubBundle });
    assert.deepEqual(await openCalls(open.log), [["-a", override]]);
});

test("showSimulator falls back to the Simulator bundle after a path failure", async t => {
    const root = await scratch(t);
    const open = await fakeOpen(root);
    const developer = join(root, "Xcode.app", "Contents", "Developer");
    const app = await makeApp(root, "Xcode.app/Contents/Developer/Applications/Simulator.app");
    const { showSimulator } = await loadModule();

    const result = await showSimulator(udid, {
        env: environment(open, developer, {
            DEVICE_LAB_TEST_PATH_EXIT: "1",
            DEVICE_LAB_TEST_PATH_STDERR: "path failed",
        }),
        ...localFs(root),
    });

    assert.deepEqual(result, { bundle: simulatorBundle });
    assert.deepEqual(await openCalls(open.log), [
        ["-a", app, "--args", "-CurrentDeviceUDID", udid],
        ["-b", simulatorBundle, "--args", "-CurrentDeviceUDID", udid],
    ]);
});

test("showSimulator tries the DeviceHub bundle after the Simulator bundle fails", async t => {
    const root = await scratch(t);
    const open = await fakeOpen(root);
    const developer = join(root, "Xcode.app", "Contents", "Developer");
    const app = await makeApp(root, "Xcode.app/Contents/Developer/Applications/Simulator.app");
    const { showSimulator } = await loadModule();

    const result = await showSimulator(udid, {
        env: environment(open, developer, {
            DEVICE_LAB_TEST_PATH_EXIT: "1",
            DEVICE_LAB_TEST_SIMULATOR_EXIT: "1",
        }),
        ...localFs(root),
    });

    assert.deepEqual(result, { bundle: deviceHubBundle });
    assert.deepEqual(await openCalls(open.log), [
        ["-a", app, "--args", "-CurrentDeviceUDID", udid],
        ["-b", simulatorBundle, "--args", "-CurrentDeviceUDID", udid],
        ["-b", deviceHubBundle],
    ]);
});

test("showSimulator reuses the cached app without probing candidates again", async t => {
    const root = await scratch(t);
    const open = await fakeOpen(root);
    const developer = join(root, "Xcode.app", "Contents", "Developer");
    const app = await makeApp(root, "Xcode.app/Contents/Developer/Applications/Simulator.app");
    const fs = localFs(root);
    let probes = 0;
    const exists = async path => {
        probes++;
        return fs.exists(path);
    };
    const listDir = async () => {
        probes++;
        return fs.listDir();
    };
    const env = environment(open, developer);
    const { showSimulator } = await loadModule();

    const first = await showSimulator(udid, { env, exists, listDir });
    const probesAfterFirst = probes;
    const second = await showSimulator(udid.toUpperCase(), { env, exists, listDir });

    assert.deepEqual(second, first);
    assert.equal(probes, probesAfterFirst);
    assert.deepEqual(await openCalls(open.log), [
        ["-a", app, "--args", "-CurrentDeviceUDID", udid],
        ["-a", app, "--args", "-CurrentDeviceUDID", udid.toUpperCase()],
    ]);
});

test("showSimulator rejects an invalid UDID before running a process", async () => {
    const { showSimulator } = await loadModule();
    let runs = 0;
    const run = async () => { runs++; };

    await assert.rejects(showSimulator("not-a-udid", { env: {}, run }), error => {
        assert.equal(error.message, "Invalid Simulator UDID.");
        return true;
    });
    assert.equal(runs, 0);
});

test("showSimulator reports the exact not-found message without stderr", async t => {
    const root = await scratch(t);
    const open = await fakeOpen(root);
    const developer = join(root, "Developer");
    const { showSimulator } = await loadModule();

    await assert.rejects(showSimulator(udid, {
        env: environment(open, developer, {
            DEVICE_LAB_TEST_SIMULATOR_EXIT: "1",
            DEVICE_LAB_TEST_DEVICES_EXIT: "1",
        }),
        ...localFs(root),
    }), error => {
        assert.equal(error.message, notFoundMessage);
        return true;
    });
    assert.deepEqual(await openCalls(open.log), [
        ["-b", simulatorBundle, "--args", "-CurrentDeviceUDID", udid],
        ["-b", deviceHubBundle],
    ]);
});

test("showSimulator appends the last first-line stderr detail when every attempt reports it", async t => {
    const root = await scratch(t);
    const open = await fakeOpen(root);
    const developer = join(root, "Developer");
    const { showSimulator } = await loadModule();

    await assert.rejects(showSimulator(udid, {
        env: environment(open, developer, {
            DEVICE_LAB_TEST_SIMULATOR_EXIT: "1",
            DEVICE_LAB_TEST_SIMULATOR_STDERR: "simulator failed\nmore detail",
            DEVICE_LAB_TEST_DEVICES_EXIT: "1",
            DEVICE_LAB_TEST_DEVICES_STDERR: "DeviceHub failed\nmore detail",
        }),
        ...localFs(root),
    }), error => {
        assert.equal(error.message, `${notFoundMessage} (last detail: DeviceHub failed)`);
        return true;
    });
});
