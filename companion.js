import { spawn } from "node:child_process";
import { join } from "node:path";
import { nodeBin, packageRoot } from "./runtime.js";

const startupTimeout = 60000;
const shutdownWatchdog = 120000;

function abortReason(signal) {
    if (signal.reason !== undefined) return signal.reason;
    const error = new Error("Device Lab companion startup was aborted.");
    error.name = "AbortError";
    return error;
}

function callerResult(promise, signal) {
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            signal.removeEventListener("abort", onAbort);
            reject(abortReason(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(value => {
            signal.removeEventListener("abort", onAbort);
            resolve(value);
        }, error => {
            signal.removeEventListener("abort", onAbort);
            reject(error);
        });
    });
}

export function createCompanionManager({ root = packageRoot, spawnProcess = spawn } = {}) {
    const sessions = new Map();

    function remove(entry) {
        if (sessions.get(entry.sessionId) === entry) sessions.delete(entry.sessionId);
    }

    function clearStartup(entry) {
        clearTimeout(entry.timer);
        entry.timer = null;
        for (const [signal, onAbort] of entry.abortListeners)
            signal.removeEventListener("abort", onAbort);
        entry.abortListeners.clear();
    }

    function fail(entry, error, removeSession = true) {
        if (entry.settled) return;
        entry.settled = true;
        clearStartup(entry);
        if (removeSession) remove(entry);
        entry.reject(error);
    }

    function terminate(entry) {
        if (entry.exited) return;
        try {
            entry.child.stdin.end();
        } catch {}
        if (entry.exited) return;
        try {
            entry.child.kill("SIGTERM");
        } catch {}
    }

    function listenForAbort(entry, signal) {
        if (!signal || entry.settled || entry.abortListeners.has(signal)) return;
        const onAbort = () => {
            if (entry.settled) return;
            fail(entry, abortReason(signal));
            terminate(entry);
        };
        entry.abortListeners.set(signal, onAbort);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
    }

    function ready(entry, origin) {
        if (entry.settled || entry.exited) return;
        entry.settled = true;
        entry.origin = origin;
        clearStartup(entry);
        entry.resolve({ origin });
    }

    function start(sessionId, { signal } = {}) {
        if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 128) {
            const rejection = Promise.reject(TypeError("Session ID must be a nonempty string of at most 128 characters."));
            rejection.catch(() => {});
            return rejection;
        }
        if (signal?.aborted) {
            const rejection = Promise.reject(abortReason(signal));
            rejection.catch(() => {});
            return rejection;
        }

        const existing = sessions.get(sessionId);
        if (existing) {
            if (existing.stopping)
                return callerResult(existing.stopPromise.then(() => start(sessionId, { signal })), signal);
            return callerResult(existing.promise, signal);
        }

        let child;
        try {
            child = spawnProcess(nodeBin, [join(root, "server.js"), "--managed"], {
                cwd: root,
                stdio: ["pipe", "pipe", "pipe"],
                env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || "0" },
            });
        } catch (error) {
            const rejection = Promise.reject(error);
            rejection.catch(() => {});
            return rejection;
        }

        const entry = {
            sessionId, child, timer: null, abortListeners: new Map(),
            settled: false, exited: false, stopping: false, stopPromise: null,
            origin: null, promise: null, reject: null, resolve: null,
            exitedPromise: null, resolveExit: null,
        };
        sessions.set(sessionId, entry);
        entry.exitedPromise = new Promise(resolve => {
            entry.resolveExit = resolve;
        });
        entry.promise = new Promise((resolve, reject) => {
            entry.resolve = resolve;
            entry.reject = reject;
        });
        entry.promise.catch(() => {});

        child.stdin.on("error", () => {});
        let errors = "";
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", chunk => {
            errors = (errors + chunk).slice(-2048);
        });
        let text = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", chunk => {
            if (entry.settled) return;
            text = (text + chunk).slice(-4096);
            const match = /Device Lab: (http:\/\/127\.0\.0\.1:\d+\/)/.exec(text);
            if (match) ready(entry, match[1]);
        });
        child.on("error", error => {
            if (!entry.settled)
                fail(entry, Error(`Could not start Device Lab: ${error.message}. Install Node.js 20+ or set DEVICE_LAB_NODE_BIN.`));
        });
        child.once("exit", (code, signal) => {
            entry.exited = true;
            entry.resolveExit({ code, signal });
            clearStartup(entry);
            remove(entry);
            if (entry.settled) return;
            const detail = errors.trim().split("\n").pop();
            fail(entry, Error(`Device Lab failed to start (${signal ?? code})${detail ? `: ${detail}` : "."}`));
        });
        entry.timer = setTimeout(() => {
            fail(entry, Error("Device Lab did not start within 60 seconds."));
            terminate(entry);
        }, startupTimeout);
        listenForAbort(entry, signal);
        return entry.promise;
    }

    function stop(sessionId) {
        const entry = sessions.get(sessionId);
        if (!entry) return Promise.resolve();
        if (entry.stopPromise) return entry.stopPromise;
        entry.stopping = true;
        if (!entry.settled)
            fail(entry, Error("Device Lab companion stopped before startup completed."), false);
        entry.stopPromise = (async () => {
            try {
                if (!entry.exited) {
                    const watchdog = setTimeout(() => {
                        if (entry.exited) return;
                        try {
                            entry.child.kill("SIGKILL");
                        } catch {}
                    }, shutdownWatchdog);
                    try {
                        entry.child.stdin.end();
                        await entry.exitedPromise;
                    } finally {
                        clearTimeout(watchdog);
                    }
                }
            } finally {
                remove(entry);
            }
        })();
        return entry.stopPromise;
    }

    function stopAll() {
        return Promise.all([...sessions.values()].map(entry => stop(entry.sessionId))).then(() => {});
    }

    return { start, stop, stopAll };
}

const companions = createCompanionManager();

export function startCompanion(sessionId, options) {
    return companions.start(sessionId, options);
}

export function stopCompanion(sessionId) {
    return companions.stop(sessionId);
}

export function stopAllCompanions() {
    return companions.stopAll();
}
