import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import test from "node:test";
import { createCompanionManager } from "./companion.js";
import { nodeBin } from "./runtime.js";

class FakeChild extends EventEmitter {
    constructor() {
        super();
        this.stdout = new EventEmitter();
        this.stdout.setEncoding = () => {};
        this.stderr = new EventEmitter();
        this.stderr.setEncoding = () => {};
        this.stdin = new EventEmitter();
        this.stdin.endCalls = 0;
        this.stdin.end = () => {
            this.stdin.endCalls++;
        };
        this.killCalls = [];
        this.kill = signal => {
            this.killCalls.push(signal);
            return true;
        };
        this.exitCode = null;
        this.signalCode = null;
    }

    print(chunk) {
        this.stdout.emit("data", chunk);
    }

    printError(chunk) {
        this.stderr.emit("data", chunk);
    }

    emitExit(code = 0, signal = null) {
        if (this.exitCode !== null || this.signalCode !== null) return;
        this.exitCode = code;
        this.signalCode = signal;
        this.emit("exit", code, signal);
    }
}

function fixture() {
    const root = join("/", "package");
    const children = [];
    const calls = [];
    const spawnProcess = (...args) => {
        calls.push(args);
        const child = new FakeChild();
        children.push(child);
        return child;
    };
    const manager = createCompanionManager({ root, spawnProcess });
    return { root, children, calls, manager };
}

test("spawns server.js from the package root and returns the printed origin", async () => {
    const { root, children, calls, manager } = fixture();
    const pending = manager.start("one");
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], nodeBin);
    if (!process.env.DEVICE_LAB_NODE_BIN) assert.notEqual(calls[0][0], process.execPath);
    assert.deepEqual(calls[0][1], [join(root, "server.js"), "--managed"]);
    assert.equal(calls[0][2].cwd, root);
    assert.deepEqual(calls[0][2].stdio, ["pipe", "pipe", "pipe"]);
    assert.equal(calls[0][2].env.PLAYWRIGHT_BROWSERS_PATH, "0");

    children[0].print("Device Lab: http://127.0.0.1:417");
    children[0].print("39/\n");
    assert.deepEqual(await pending, { origin: "http://127.0.0.1:41739/" });
});

test("validates session IDs before spawning", async () => {
    const { children, manager } = fixture();
    for (const sessionId of [undefined, null, 42, "", "   ", "x".repeat(129)])
        await assert.rejects(manager.start(sessionId), /Session ID/);
    assert.equal(children.length, 0);

    const sessionId = "x".repeat(128);
    const pending = manager.start(sessionId);
    children[0].print("Device Lab: http://127.0.0.1:41739/");
    assert.deepEqual(await pending, { origin: "http://127.0.0.1:41739/" });
});

test("deduplicates pending and live starts for one session", async () => {
    const { children, manager } = fixture();
    const first = manager.start("same");
    const concurrent = manager.start("same");
    assert.strictEqual(concurrent, first);
    assert.equal(children.length, 1);
    children[0].print("Device Lab: http://127.0.0.1:41739/");
    assert.deepEqual(await first, { origin: "http://127.0.0.1:41739/" });
    assert.deepEqual(await concurrent, { origin: "http://127.0.0.1:41739/" });
    assert.strictEqual(manager.start("same"), first);
    assert.equal(children.length, 1);
});

test("gives different sessions independent children and origins", async () => {
    const { children, manager } = fixture();
    const first = manager.start("one");
    const second = manager.start("two");
    assert.equal(children.length, 2);
    children[0].print("Device Lab: http://127.0.0.1:41001/");
    children[1].print("Device Lab: http://127.0.0.1:41002/");
    assert.deepEqual(await first, { origin: "http://127.0.0.1:41001/" });
    assert.deepEqual(await second, { origin: "http://127.0.0.1:41002/" });
});

test("rejects on early exit and allows the session to restart", async () => {
    const { children, manager } = fixture();
    const pending = manager.start("restart");
    children[0].printError("launch output\nfatal error\n");
    children[0].emitExit(1);
    await assert.rejects(pending, /Device Lab failed to start \(1\): fatal error/);

    const restarted = manager.start("restart");
    assert.equal(children.length, 2);
    children[1].print("Device Lab: http://127.0.0.1:41740/");
    assert.deepEqual(await restarted, { origin: "http://127.0.0.1:41740/" });
});

test("rejects on a spawn error", async () => {
    const { children, manager } = fixture();
    const pending = manager.start("spawn-error");
    children[0].emit("error", Error("spawn failed"));
    await assert.rejects(pending, /Could not start Device Lab: spawn failed/);
});

test("abort during initial start terminates the child and permits restart", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { children, manager } = fixture();
    const controller = new AbortController();
    const pending = manager.start("abort", { signal: controller.signal });
    const rejection = assert.rejects(pending, { name: "AbortError" });
    controller.abort();
    t.mock.timers.tick(60000);
    await rejection;
    assert.equal(children[0].stdin.endCalls, 1);
    assert.deepEqual(children[0].killCalls, ["SIGTERM"]);

    const restarted = manager.start("abort");
    children[1].print("Device Lab: http://127.0.0.1:41740/");
    assert.deepEqual(await restarted, { origin: "http://127.0.0.1:41740/" });

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await assert.rejects(manager.start("unused", { signal: alreadyAborted.signal }), { name: "AbortError" });
    assert.equal(children.length, 2);
});

test("duplicate caller abort rejects without terminating the shared startup", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { children, manager } = fixture();
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = manager.start("shared", { signal: firstController.signal });
    const second = manager.start("shared", { signal: secondController.signal });
    const pending = Symbol("pending");
    let outcome = pending;
    second.then(() => {
        outcome = "resolved";
    }, error => {
        outcome = error;
    });
    secondController.abort();
    await Promise.resolve();
    assert.notEqual(outcome, pending);
    assert.equal(outcome.name, "AbortError");
    assert.equal(children.length, 1);
    assert.equal(children[0].stdin.endCalls, 0);
    assert.deepEqual(children[0].killCalls, []);

    children[0].print("Device Lab: http://127.0.0.1:41739/");
    assert.deepEqual(await first, { origin: "http://127.0.0.1:41739/" });
    assert.deepEqual(await manager.start("shared"), { origin: "http://127.0.0.1:41739/" });
    assert.equal(children.length, 1);
    assert.equal(children[0].exitCode, null);
    assert.equal(children[0].signalCode, null);
    assert.equal(children[0].stdin.endCalls, 0);
    assert.deepEqual(children[0].killCalls, []);
});

test("startup timeout rejects and terminates the child", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { children, manager } = fixture();
    const pending = manager.start("slow");
    const rejection = assert.rejects(pending, /did not start within 60 seconds/);
    t.mock.timers.tick(60000);
    await rejection;
    assert.equal(children[0].stdin.endCalls, 1);
    assert.deepEqual(children[0].killCalls, ["SIGTERM"]);
});

test("stop during startup cancels the startup timer and keeps the shutdown watchdog", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { children, manager } = fixture();
    const pending = manager.start("starting-stop");
    const rejection = assert.rejects(pending, /stopped before startup completed/);
    const stopping = manager.stop("starting-stop");
    await rejection;
    t.mock.timers.tick(60000);
    assert.deepEqual(children[0].killCalls, []);
    t.mock.timers.tick(60000);
    assert.deepEqual(children[0].killCalls, ["SIGKILL"]);
    children[0].emitExit(null, "SIGKILL");
    await stopping;
});

test("stop ends stdin once and is idempotent", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { children, manager } = fixture();
    const pending = manager.start("one");
    children[0].print("Device Lab: http://127.0.0.1:41739/");
    await pending;

    const first = manager.stop("one");
    const second = manager.stop("one");
    assert.strictEqual(first, second);
    assert.equal(children[0].stdin.endCalls, 1);
    children[0].emitExit(0);
    await Promise.all([first, second]);
    await manager.stop("one");
    assert.equal(children[0].stdin.endCalls, 1);
});

test("stop escalates to SIGKILL after 120 seconds and awaits exit", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { children, manager } = fixture();
    const pending = manager.start("slow-stop");
    children[0].print("Device Lab: http://127.0.0.1:41739/");
    await pending;

    const stopping = manager.stop("slow-stop");
    t.mock.timers.tick(119999);
    assert.deepEqual(children[0].killCalls, []);
    t.mock.timers.tick(1);
    assert.deepEqual(children[0].killCalls, ["SIGKILL"]);
    children[0].emitExit(null, "SIGKILL");
    await stopping;
});

test("stopAll stops every session and is safe to repeat", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { children, manager } = fixture();
    const first = manager.start("one");
    const second = manager.start("two");
    children[0].print("Device Lab: http://127.0.0.1:41001/");
    children[1].print("Device Lab: http://127.0.0.1:41002/");
    await Promise.all([first, second]);

    const stopping = manager.stopAll();
    assert.deepEqual(children.map(child => child.stdin.endCalls), [1, 1]);
    children.forEach(child => child.emitExit(0));
    await stopping;
    await manager.stopAll();
    assert.deepEqual(children.map(child => child.stdin.endCalls), [1, 1]);
});
