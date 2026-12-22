import assert from "node:assert/strict";
import test from "node:test";
import defaultPlugin, { createDeviceLabPlugin } from "./index.js";

const udid = "123E4567-E89B-42D3-A456-426614174000";
const deviceType = "com.apple.CoreSimulator.SimDeviceType.iPhone-15-Pro";
const origin = "http://127.0.0.1:3000/";

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

async function within(promise, label) {
    let timer;
    const expired = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(`${label} timed out.`)), 1000);
    });
    try {
        return await Promise.race([promise, expired]);
    } finally {
        clearTimeout(timer);
    }
}

function toolContext() {
    return {
        signal: new AbortController().signal,
        sessionID: "session-test",
        agent: "agent-test",
        messageID: "message-test",
        id: "call-test",
    };
}

async function createHarness(overrides = {}, events = []) {
    const namespaces = [];
    const tools = new Map();
    const permissionCalls = [];
    let permissionEvaluation;
    let definition;
    let handlers;
    const dependencies = {
        inventory: async () => ({ configured: null, devices: [], deviceTypes: [] }),
        select: async input => ({ udid: input.udid }),
        startInstall: () => ({ id: "job-default", state: "running" }),
        waitInstall: async () => ({ udid }),
        getInstall: id => ({ id, state: "running" }),
        cancelInstall: id => ({ id, state: "error", error: "cancelled" }),
        stopInstalls: () => {},
        checkBrowser: async () => ({ installed: false }),
        startBrowser: () => ({ id: "browser-job-default", state: "running" }),
        getBrowserJob: id => ({ id, state: "running" }),
        cancelBrowser: id => ({ id, state: "error", error: "cancelled" }),
        stopBrowsers: () => {},
        start: async () => ({ origin }),
        stop: async () => {},
        stopAll: async () => {},
        shutdown: async () => { events.push("shutdown"); },
        idleShutdownMs: 0,
        ...overrides,
    };
    const ctx = {
        permission: {
            async hook(name, callback) {
                assert.equal(name, "evaluate");
                permissionEvaluation = callback;
                return { async dispose() { events.push("permission.dispose"); } };
            },
            async assert(input) {
                permissionCalls.push(input);
                await overrides.assertPermission?.(input);
            },
        },
        rpc: {
            async register(rpcDefinition, rpcHandlers) {
                definition = rpcDefinition;
                handlers = rpcHandlers;
                return {
                    async dispose() {
                        events.push("rpc.dispose");
                    },
                };
            },
        },
        tool: {
            async transform(callback) {
                await callback({
                    namespace: value => namespaces.push(value),
                    add: value => tools.set(value.name, value),
                });
                return {
                    async dispose() {
                        events.push("tools.dispose");
                    },
                };
            },
        },
    };
    const plugin = createDeviceLabPlugin(dependencies);
    const cleanup = await plugin.setup(ctx);
    return {
        plugin, definition, handlers, namespaces, tools, cleanup, events, permissionCalls,
        evaluatePermission: evaluation => permissionEvaluation(evaluation),
    };
}

test("plugin and RPC registration expose the Device Lab public methods", async () => {
    const harness = await createHarness();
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

    assert.equal(harness.plugin.id, "device-lab");
    assert.equal(defaultPlugin.id, "device-lab");
    assert.equal(harness.definition.id, "device-lab");
    assert.deepEqual(Object.keys(harness.definition.methods).sort(), [...methods].sort());
    assert.deepEqual(Object.keys(harness.handlers).sort(), [...methods].sort());
});

test("RPC browser status returns the injected status", async () => {
    const status = { installed: true };
    const calls = [];
    const harness = await createHarness({
        checkBrowser: (...args) => {
            calls.push(args);
            return status;
        },
    });

    assert.equal(await harness.handlers.browserStatus({}), status);
    assert.deepEqual(calls, [[]]);
});

test("RPC browser install/status/cancel forward download approval and job IDs", async () => {
    const job = { id: "browser-job-rpc", state: "running" };
    const status = { id: job.id, state: "ready", installed: true };
    const cancelled = { id: job.id, state: "error", error: "cancelled" };
    const calls = [];
    const harness = await createHarness({
        startBrowser: input => {
            calls.push({ method: "start", input });
            return job;
        },
        getBrowserJob: id => {
            calls.push({ method: "status", id });
            return status;
        },
        cancelBrowser: id => {
            calls.push({ method: "cancel", id });
            return cancelled;
        },
    });
    const input = { download: true };

    assert.equal(await harness.handlers.installBrowser(input), job);
    assert.equal(await harness.handlers.browserInstall({ id: job.id }), status);
    assert.equal(await harness.handlers.cancelBrowserInstall({ id: job.id }), cancelled);
    assert.deepEqual(calls, [
        { method: "start", input },
        { method: "status", id: job.id },
        { method: "cancel", id: job.id },
    ]);
    assert.equal(calls[0].input, input);
    assert.deepEqual(calls[0].input, { download: true });
});

test("RPC job lookups and cancellation expose a typed missing-job error", async () => {
    const missing = () => {
        throw Object.assign(Error("Installation job not found."), { deviceLabCode: "job-not-found" });
    };
    const harness = await createHarness({
        getBrowserJob: missing,
        cancelBrowser: missing,
        getInstall: missing,
        cancelInstall: missing,
    });
    const context = { error: (type, message, data) => ({ type, message, data }) };

    for (const method of ["browserInstall", "cancelBrowserInstall", "simulatorInstall", "cancelSimulatorInstall"]) {
        assert.deepEqual(await harness.handlers[method]({ id: "expired-job" }, context), {
            type: "job-not-found", message: "Installation job not found.", data: {},
        });
    }
});

test("agent registration exposes namespaced object-schema codemode tools", async () => {
    const harness = await createHarness();

    assert.equal(harness.namespaces.length, 1);
    assert.equal(harness.namespaces[0].name, "device_lab");
    assert.deepEqual([...harness.tools.keys()].sort(), ["install_ios", "select_ios", "simulators"]);
    for (const tool of harness.tools.values()) {
        assert.equal(tool.input.type, "object");
        assert.deepEqual(tool.options, { namespace: "device_lab", codemode: true });
        assert.equal(typeof tool.execute, "function");
    }
    assert.deepEqual(harness.tools.get("simulators").input, {
        type: "object",
        additionalProperties: false,
    });
    assert.deepEqual(harness.tools.get("install_ios").input, {
        type: "object",
        properties: {
            deviceType: { type: "string", minLength: 1, maxLength: 256 },
            download: { type: "boolean" },
        },
        required: ["deviceType"],
        additionalProperties: false,
    });
    assert.deepEqual(harness.tools.get("select_ios").input, {
        type: "object",
        properties: { udid: { type: "string", minLength: 36, maxLength: 36 } },
        required: ["udid"],
        additionalProperties: false,
    });
});

test("agent downloads require host approval before starting a job", async () => {
    let starts = 0;
    const harness = await createHarness({
        startInstall: () => {
            starts++;
            return { id: "must-not-start", state: "running" };
        },
        assertPermission: async () => { throw Error("approval denied"); },
    });
    const input = { deviceType, download: true };

    await assert.rejects(harness.tools.get("install_ios").execute(input, toolContext()), /approval denied/);

    assert.equal(starts, 0);
    assert.equal(harness.permissionCalls.length, 1);
    assert.deepEqual(harness.permissionCalls[0], {
        sessionID: "session-test",
        agent: "agent-test",
        action: "device_lab.install_ios.download",
        resources: [deviceType],
        metadata: { deviceType },
        source: { type: "tool", messageID: "message-test", id: "call-test" },
    });
    const allowed = { action: "device_lab.install_ios.download", effect: "allow" };
    await harness.evaluatePermission(allowed);
    assert.equal(allowed.effect, "ask");
    const denied = { action: "device_lab.install_ios.download", effect: "deny" };
    await harness.evaluatePermission(denied);
    assert.equal(denied.effect, "deny");
    const unrelated = { action: "read", effect: "allow" };
    await harness.evaluatePermission(unrelated);
    assert.equal(unrelated.effect, "allow");
});

test("agent installation without a download does not request permission", async () => {
    const harness = await createHarness();

    await harness.tools.get("install_ios").execute({ deviceType, download: false }, toolContext());

    assert.equal(harness.permissionCalls.length, 0);
});

test("session RPC downloads require host approval before starting either job", async () => {
    const starts = [];
    const harness = await createHarness({
        startBrowser: input => {
            starts.push({ method: "browser", input });
            return { id: "must-not-start-browser", state: "running" };
        },
        startInstall: input => {
            starts.push({ method: "simulator", input });
            return { id: "must-not-start-simulator", state: "running" };
        },
        assertPermission: async () => { throw Error("approval denied"); },
    });
    const sessionId = "session-rpc";
    const agent = "agent-rpc";

    await assert.rejects(harness.handlers.agentInstallBrowser({ sessionId, agent, download: true }), /approval denied/);
    await assert.rejects(harness.handlers.agentInstallSimulator({ sessionId, agent, deviceType, download: true }), /approval denied/);

    assert.deepEqual(starts, []);
    assert.deepEqual(harness.permissionCalls, [
        {
            sessionID: sessionId,
            agent,
            action: "device_lab.install_browser.download",
            resources: ["chromium"],
            metadata: { download: true },
        },
        {
            sessionID: sessionId,
            agent,
            action: "device_lab.install_ios.download",
            resources: [deviceType],
            metadata: { deviceType },
        },
    ]);
    for (const action of ["device_lab.install_browser.download", "device_lab.install_ios.download"]) {
        const allowed = { action, effect: "allow" };
        await harness.evaluatePermission(allowed);
        assert.equal(allowed.effect, "ask");
        const denied = { action, effect: "deny" };
        await harness.evaluatePermission(denied);
        assert.equal(denied.effect, "deny");
    }
    const unrelated = { action: "read", effect: "allow" };
    await harness.evaluatePermission(unrelated);
    assert.equal(unrelated.effect, "allow");
});

test("approved session RPC downloads forward only installer inputs", async () => {
    const browserJob = { id: "browser-job-agent", state: "running" };
    const simulatorJob = { id: "simulator-job-agent", state: "running" };
    const starts = [];
    const harness = await createHarness({
        startBrowser: input => {
            starts.push({ method: "browser", input });
            return browserJob;
        },
        startInstall: input => {
            starts.push({ method: "simulator", input });
            return simulatorJob;
        },
    });

    assert.equal(await harness.handlers.agentInstallBrowser({
        sessionId: "session-browser", agent: "agent-browser", download: true,
    }), browserJob);
    assert.equal(await harness.handlers.agentInstallSimulator({
        sessionId: "session-simulator", agent: "agent-simulator", deviceType, download: true,
    }), simulatorJob);
    assert.deepEqual(starts, [
        { method: "browser", input: { download: true } },
        { method: "simulator", input: { deviceType, download: true } },
    ]);
    assert.deepEqual(harness.permissionCalls, [
        {
            sessionID: "session-browser",
            agent: "agent-browser",
            action: "device_lab.install_browser.download",
            resources: ["chromium"],
            metadata: { download: true },
        },
        {
            sessionID: "session-simulator",
            agent: "agent-simulator",
            action: "device_lab.install_ios.download",
            resources: [deviceType],
            metadata: { deviceType },
        },
    ]);
});

test("session RPC Simulator installation with false or omitted download needs no approval", async () => {
    const job = { id: "simulator-job-no-download", state: "running" };
    const starts = [];
    const harness = await createHarness({
        startInstall: input => {
            starts.push(input);
            return job;
        },
    });
    const input = { sessionId: "session-simulator", deviceType };

    assert.equal(await harness.handlers.agentInstallSimulator({ ...input, download: false }), job);
    assert.equal(await harness.handlers.agentInstallSimulator(input), job);

    assert.deepEqual(starts, [
        { deviceType, download: false },
        { deviceType, download: false },
    ]);
    assert.equal(harness.permissionCalls.length, 0);
});

test("RPC and agent inventory/select forward signals and return public values", async () => {
    const inventory = {
        configured: udid,
        devices: [{ udid, name: "Device Lab — iPhone 15 Pro" }],
        deviceTypes: [{ identifier: deviceType, name: "iPhone 15 Pro" }],
    };
    const selected = { udid, name: "Device Lab — iPhone 15 Pro", state: "Shutdown" };
    const inventoryCalls = [];
    const selectCalls = [];
    const harness = await createHarness({
        inventory: async options => {
            inventoryCalls.push(options);
            return inventory;
        },
        select: async options => {
            selectCalls.push(options);
            return selected;
        },
    });
    const context = toolContext();

    assert.equal(await harness.handlers.simulators({}, context), inventory);
    assert.equal(await harness.handlers.selectSimulator({ udid }, context), selected);
    assert.deepEqual(await harness.tools.get("simulators").execute({}, context), {
        content: JSON.stringify(inventory, null, 2),
    });
    assert.deepEqual(await harness.tools.get("select_ios").execute({ udid }, context), {
        content: JSON.stringify(selected, null, 2),
    });

    assert.equal(inventoryCalls.length, 2);
    for (const call of inventoryCalls) {
        assert.deepEqual(Object.keys(call), ["signal"]);
        assert.equal(call.signal, context.signal);
    }
    assert.equal(selectCalls.length, 2);
    for (const call of selectCalls) {
        assert.deepEqual(Object.keys(call).sort(), ["signal", "udid"]);
        assert.equal(call.udid, udid);
        assert.equal(call.signal, context.signal);
    }
});

test("RPC install returns the job view and status/cancel use its ID", async () => {
    const job = { id: "job-rpc", state: "running" };
    const status = { id: job.id, state: "ready", device: { udid } };
    const cancelled = { id: job.id, state: "error", error: "cancelled" };
    const calls = [];
    const harness = await createHarness({
        startInstall: input => {
            calls.push({ method: "start", input });
            return job;
        },
        getInstall: id => {
            calls.push({ method: "status", id });
            return status;
        },
        cancelInstall: id => {
            calls.push({ method: "cancel", id });
            return cancelled;
        },
    });
    const input = { deviceType, download: false };
    const context = toolContext();

    assert.equal(await harness.handlers.installSimulator(input, context), job);
    assert.equal(await harness.handlers.simulatorInstall({ id: job.id }, context), status);
    assert.equal(await harness.handlers.cancelSimulatorInstall({ id: job.id }, context), cancelled);
    assert.deepEqual(calls, [
        { method: "start", input },
        { method: "status", id: job.id },
        { method: "cancel", id: job.id },
    ]);
});

test("agent install starts then waits with the signal and preserves download approval", async () => {
    const job = { id: "job-agent", state: "running" };
    const device = { udid, name: "Device Lab — iPhone 15 Pro", created: true };
    const calls = [];
    let startInput;
    let waitId;
    let waitOptions;
    const harness = await createHarness({
        startInstall: input => {
            calls.push("start");
            startInput = input;
            return job;
        },
        waitInstall: async (id, options) => {
            calls.push("wait");
            waitId = id;
            waitOptions = options;
            await Promise.resolve();
            return device;
        },
    });
    const input = { deviceType, download: true };
    const context = toolContext();
    const tool = harness.tools.get("install_ios");

    assert.deepEqual(await tool.execute(input, context), {
        content: JSON.stringify(device, null, 2),
    });
    assert.deepEqual(calls, ["start", "wait"]);
    assert.equal(harness.permissionCalls.length, 1);
    assert.equal(harness.permissionCalls[0].action, "device_lab.install_ios.download");
    assert.equal(startInput, input);
    assert.deepEqual(startInput, { deviceType, download: true });
    assert.equal(waitId, job.id);
    assert.deepEqual(Object.keys(waitOptions), ["signal"]);
    assert.equal(waitOptions.signal, context.signal);
    assert.match(tool.description, /download=true only after the user explicitly approves Apple's large iOS runtime download/);
});

test("companion RPC forwards session/signal and awaits stop", async t => {
    const sessionId = "session-123";
    const context = toolContext();
    const stopping = deferred();
    t.after(() => stopping.resolve());
    let startCall;
    let stopCall;
    const harness = await createHarness({
        start: async (id, options) => {
            startCall = { id, options };
            return { origin };
        },
        stop: id => {
            stopCall = id;
            return stopping.promise;
        },
    });

    assert.deepEqual(await harness.handlers.companionStart({ sessionId }, context), { origin });
    assert.equal(startCall.id, sessionId);
    assert.deepEqual(Object.keys(startCall.options), ["signal"]);
    assert.equal(startCall.options.signal, context.signal);

    let settled = false;
    const stopped = harness.handlers.companionStop({ sessionId }, context).then(value => {
        settled = true;
        return value;
    });
    await Promise.resolve();
    assert.equal(stopCall, sessionId);
    assert.equal(settled, false);
    stopping.resolve();
    assert.deepEqual(await stopped, {});
});

test("the last companion keeps the Simulator warm until its idle timer", async t => {
    const shutdowns = [];
    const harness = await createHarness({
        shutdown: async () => { shutdowns.push("shutdown"); },
        idleShutdownMs: 40,
    });
    const context = toolContext();

    await harness.handlers.companionStart({ sessionId: "first" }, context);
    await harness.handlers.companionStart({ sessionId: "second" }, context);
    await harness.handlers.companionStop({ sessionId: "first" }, context);
    assert.deepEqual(shutdowns, [], "an open panel still needs the warm Simulator");

    await harness.handlers.companionStop({ sessionId: "second" }, context);
    await new Promise(done => setTimeout(done, 120));
    assert.deepEqual(shutdowns, ["shutdown"], "the idle timer hands the memory back");

    await harness.cleanup();
    assert.deepEqual(shutdowns, ["shutdown"], "an already released Simulator is not stopped twice");
});

test("cleanup disposes registrations, stops browsers then installs, and awaits companions", async t => {
    const events = [];
    const stopAllStarted = deferred();
    const stopAllReleased = deferred();
    t.after(() => stopAllReleased.resolve());
    const harness = await createHarness({
        stopBrowsers: () => events.push("stopBrowsers"),
        stopInstalls: () => events.push("stopInstalls"),
        stopAll: () => {
            events.push("stopAll:start");
            stopAllStarted.resolve();
            return stopAllReleased.promise.then(() => events.push("stopAll:end"));
        },
    }, events);

    let cleaned = false;
    const cleaning = harness.cleanup().then(() => {
        cleaned = true;
    });
    await within(stopAllStarted.promise, "cleanup stopAll");
    assert.deepEqual(events, ["tools.dispose", "rpc.dispose", "permission.dispose", "stopBrowsers", "stopInstalls", "stopAll:start"]);
    assert.equal(cleaned, false);

    stopAllReleased.resolve();
    await within(cleaning, "cleanup completion");
    assert.equal(cleaned, true);
    assert.deepEqual(events, [
        "tools.dispose",
        "rpc.dispose",
        "permission.dispose",
        "stopBrowsers",
        "stopInstalls",
        "stopAll:start",
        "stopAll:end",
    ]);
});
