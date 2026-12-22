import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("./rune/init.js", import.meta.url), "utf8");
const origin = "http://127.0.0.1:32123/";
const sessionId = "session-fixture";
const url = "https://example.test/";
const iosDeviceType = "com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro";

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

const plain = value => JSON.parse(JSON.stringify(value));

function find(predicate, node) {
    if (!node || typeof node !== "object") return undefined;
    if (predicate(node)) return node;
    for (const arg of node.args ?? []) {
        if (!Array.isArray(arg)) continue;
        for (const child of arg) {
            const match = find(predicate, child);
            if (match) return match;
        }
    }
    return undefined;
}

function control(tree, key) {
    return find(node => node.name === "button" && node.args[0]?.key === key, tree)?.args[0];
}

function selection(tree, key) {
    return find(node => node.name === "select" && node.args[0]?.key === key, tree)?.args[0];
}

function createHarness(options = {}) {
    const ui = new Proxy({}, {
        get: (_, name) => (...args) => ({ name, args }),
    });
    const calls = [];
    const embeds = [];
    const messages = [];
    const confirmations = [];
    const selections = [];
    const spawnCalls = [];
    const waits = [];
    const spawned = [];
    const opened = [];
    const closed = [];
    const closedPanels = [];
    const toasts = [];
    let panel;
    let command;
    let messageHandler;
    let embedChangeHandler;
    let embedStatus = { status: "ready" };
    const mcpTools = new Map();
    const delays = [];
    let signalVersion = 0;
    let signalReads = 0;

    function respond(method, input) {
        if (Object.hasOwn(options.responses ?? {}, method)) {
            const response = options.responses[method];
            return typeof response === "function" ? response(input) : response;
        }
        if (method === "companionStart") return { origin };
        if (method === "browserStatus") return { installed: false };
        if (method === "simulators") return { devices: [], deviceTypes: [], configured: "" };
        if (["companionStop", "cancelBrowserInstall", "cancelSimulatorInstall"].includes(method)) return {};
        throw Error(`Unexpected RPC: ${method}`);
    }

    const services = {
        App: { Arg: () => options.pluginDir ?? "" },
        Dialog: {
            ConfirmAsync(settings) {
                confirmations.push(settings);
                const answer = typeof options.confirm === "function"
                    ? options.confirm(settings, confirmations.length)
                    : options.confirm ?? false;
                return Promise.resolve(answer);
            },
            SelectAsync(settings) {
                selections.push(settings);
                const answer = typeof options.select === "function"
                    ? options.select(settings, selections.length)
                    : options.select;
                return Promise.resolve(answer);
            },
        },
        Embeds: {
            Available: () => true,
            CreateAsync(settings) {
                embeds.push(settings);
                return Promise.resolve(options.createEmbed
                    ? options.createEmbed(settings, embeds.length)
                    : `embed-${embeds.length}`);
            },
            Close(id) { closed.push(id); },
            PostMessage(id, message) {
                messages.push({ id, message });
                return true;
            },
            State: () => embedStatus,
            Message: { Connect(callback) { messageHandler = callback; } },
            Changed: { Connect(callback) { embedChangeHandler = callback; } },
        },
        Layout: {
            OpenPanel: (id, props) => { opened.push({ id, props }); },
            ClosePanel: (id, props) => { closedPanels.push({ id, props }); },
        },
        Process: {
            Spawn(settings) {
                spawnCalls.push(settings);
                throw Error("The legacy Process.Spawn path must not run in package mode.");
            },
        },
        Server: {
            RpcAsync(service, method, input, rpcOptions) {
                calls.push({ service, method, input, options: rpcOptions });
                let output;
                try {
                    output = respond(method, input);
                } catch (error) {
                    return Promise.reject(error);
                }
                return Promise.resolve(output).then(value => value?.ok === false && value?.json
                    ? value
                    : { ok: true, json: { output: value } });
            },
        },
        Sessions: {
            Routed: () => ({ id: sessionId }),
            Get: id => ({ id, directory: "/workspace", agent: "lead" }),
        },
        Theme: {
            Resolve: () => "#11223344",
            Changed: { Connect() {} },
        },
        Toast: {
            Info: (title, message) => { toasts.push({ kind: "info", title, message }); },
            Error: (title, message) => { toasts.push({ kind: "error", title, message }); },
        },
    };

    const task = {
        spawn(callback) {
            const record = { state: "pending" };
            const promise = (async () => callback())();
            record.promise = promise;
            spawned.push(record);
            promise.then(
                () => { record.state = "fulfilled"; },
                () => { record.state = "rejected"; },
            );
            return promise;
        },
        wait(ms) {
            const pending = deferred();
            waits.push({ ms, ...pending });
            return pending.promise;
        },
        delay(seconds, callback) {
            const handle = { seconds, callback, cancelled: false };
            delays.push(handle);
            return handle;
        },
        cancel(handle) {
            if (handle) handle.cancelled = true;
        },
    };

    function localRequire(specifier) {
        if (specifier === "@opencode/plugin") return { defineWindow: setup => setup };
        if (specifier === "@opencode/ui") return ui;
        throw Error(`Unexpected require: ${specifier}`);
    }

    const module = { exports: {} };
    runInNewContext(source, {
        module,
        exports: module.exports,
        require: localRequire,
        task,
    }, { filename: "rune/init.js" });

    const ctx = {
        GetService(name) {
            if (!services[name]) throw Error(`Unexpected service: ${name}`);
            return services[name];
        },
        CreateSignal: () => ({
            Fire() { signalVersion++; },
            Version() { signalReads++; return signalVersion; },
        }),
        CreateEditor(initial) {
            let value = initial;
            let focused = false;
            return {
                Text: () => value,
                SetText(next) { value = next; },
                Focused: () => focused,
                Focus() { focused = true; },
            };
        },
        AddPanel(definition) { panel = definition; },
        AddCommand(definition) { command = definition; },
        AddMcpTool(definition) { mcpTools.set(definition.name, definition); },
        Disposing: { Connect() {} },
    };
    module.exports(ctx);

    async function flush() {
        // Drain promise jobs without timers; pending RPCs and waits stay manually controlled.
        for (let index = 0; index < 24; index++) await Promise.resolve();
    }

    async function focus() {
        panel.onFocus({ sessionId });
        await flush();
    }

    async function close() {
        panel.onClose({ sessionId });
        await flush();
    }

    function render(width = 800) {
        return panel.render({ Handler: action => action }, { sessionId, width });
    }

    function emitEmbed(message, id = "embed-1") {
        assert.ok(messageHandler, "Embed message handler is registered");
        messageHandler(id, message);
    }

    function ready(address) {
        if (address) command.run(address);
        emitEmbed({ ready: true });
        if (address) emitEmbed({ busy: false });
        messages.length = 0;
    }

    async function releaseWait(index = 0) {
        assert.ok(waits[index], `Expected task.wait at index ${index}`);
        waits[index].resolve();
        await flush();
    }

    return {
        calls,
        embeds,
        messages,
        confirmations,
        selections,
        spawnCalls,
        waits,
        spawned,
        opened,
        closed,
        closedPanels,
        toasts,
        panel,
        command,
        focus,
        close,
        flush,
        render,
        emitEmbed,
        emitEmbedStatus(status, id = "embed-1") {
            assert.ok(embedChangeHandler, "Embed status handler is registered");
            embedStatus = { status };
            embedChangeHandler(id);
        },
        mcpTools,
        delays,
        callTool(name, args, context = {}) {
            const tool = mcpTools.get(name);
            assert.ok(tool, `MCP tool ${name} is registered`);
            return tool.call(args, {
                sessionId: "agent-session",
                targetSessionId: sessionId,
                directory: "/workspace",
                ...context,
            });
        },
        expireDelay(index = 0) {
            const handle = delays[index];
            assert.ok(handle, `Expected task.delay at index ${index}`);
            assert.equal(handle.cancelled, false);
            handle.callback();
        },
        ready,
        releaseWait,
        method: name => calls.filter(call => call.method === name),
        signalReads: () => signalReads,
    };
}

async function openAgentPanel(h, config = { url }) {
    const opening = h.callTool("device_lab_open", config);
    await h.flush();
    h.emitEmbed({ ready: true });
    await h.flush();
    const message = h.messages.find(item => item.message.requestId);
    assert.ok(message, "open request reached the embed");
    h.emitEmbed({ busy: false, generation: 0, url: config.url, back: false, forward: false });
    h.emitEmbed({ requestId: message.message.requestId, result: {
        id: "run-1", width: 375, height: 812, mode: config.mode || "emulate",
    } });
    await opening;
    return message;
}

test("package focus uses local RPC, unwraps the origin, and shows Chromium setup", async () => {
    const h = createHarness();
    await h.focus();

    assert.equal(h.spawnCalls.length, 0);
    const start = h.method("companionStart")[0];
    assert.equal(start.service, "device-lab");
    assert.deepEqual({ ...start.input }, { sessionId });
    assert.deepEqual({ ...start.options }, { timeout: 90, server: "local" });
    assert.equal(h.embeds.length, 1);
    assert.equal(h.embeds[0].url, `${origin}#rune`);
    assert.equal(h.method("browserStatus").length, 1);
    assert.ok(h.calls.every(call => call.options.server === "local"));
    assert.equal(h.method("installBrowser").length, 0);

    const setup = control(h.render(), "device-lab-setup-browser");
    assert.equal(setup.text, "Set up Chromium");
    assert.ok(h.signalReads() > 0);
    h.emitEmbed({ ready: true });
    assert.ok(find(node => node.name === "embed" && node.args[0]?.embed === "embed-1", h.render()));
});

test("agent MCP tools open and drive the same visible panel with correlated results", async () => {
    const h = createHarness();
    assert.deepEqual([...h.mcpTools.keys()].sort(), ["device_lab_action", "device_lab_open"]);
    const opening = h.callTool("device_lab_open", { url });
    let openState = "pending";
    opening.then(() => { openState = "fulfilled"; }, () => { openState = "rejected"; });
    assert.deepEqual(plain(h.opened), [{ id: "simulation", props: { sessionId } }]);
    assert.equal(h.method("companionStart").length, 1, "agent open does not depend on a later focus event");
    await h.focus();
    h.emitEmbed({ ready: true });
    await h.flush();

    const openMessage = h.messages.find(item => item.message.requestId);
    assert.ok(openMessage, "open request reached the embed");
    const openRequestId = openMessage.message.requestId;
    assert.equal(openMessage.message.run, true);
    assert.equal(openMessage.message.config.url, url);
    assert.equal(h.method("companionStart")[0].input.sessionId, sessionId, "the routed target owns the companion");
    h.emitEmbed({ ready: true });
    assert.equal(h.messages.at(-1).message.requestId, undefined, "a duplicate handshake cannot reuse the open ID");
    h.emitEmbed({ requestId: "late-request", error: "Stale failure" });
    await h.flush();
    assert.equal(openState, "pending", "late results are ignored");
    h.emitEmbed({ busy: false, generation: 0, url, back: false, forward: false });
    h.emitEmbed({ requestId: openRequestId, result: { id: "run-1", width: 375, height: 812, mode: "emulate" } });
    assert.deepEqual(plain(await opening), {
        sessionId, id: "run-1", width: 375, height: 812, mode: "emulate",
    });
    assert.equal(h.delays[0].cancelled, true, "a result cancels its timeout");

    const actionPromise = h.callTool("device_lab_action", { action: "tap", x: 30, y: 40 });
    const actionMessage = h.messages.find(item => item.message.action === "tap");
    assert.ok(actionMessage, "action reached the same embed");
    assert.equal(actionMessage.id, openMessage.id);
    const actionRequestId = actionMessage.message.requestId;
    assert.deepEqual(plain(actionMessage.message), {
        action: "tap", fields: { x: 30, y: 40 }, requestId: actionRequestId,
    });
    h.emitEmbed({ requestId: actionRequestId, result: { ok: true } });
    assert.deepEqual(plain(await actionPromise), { sessionId, action: "tap", result: { ok: true } });

    const imagePromise = h.callTool("device_lab_action", { action: "frame", image: true });
    const imageMessage = h.messages.find(item => item.message.action === "frame");
    h.emitEmbed({ requestId: imageMessage.message.requestId,
        result: { image: "cG5n", safari: true, width: 390, height: 844 } });
    const image = await imagePromise;
    assert.equal(image.mimeType, "image/png");
    assert.equal(image.image, "cG5n");
    assert.deepEqual(JSON.parse(image.text), { sessionId, safari: true, width: 390, height: 844 });

    const failure = h.callTool("device_lab_action", { action: "reload" });
    const rejection = assert.rejects(failure, /Action failed/);
    const failureMessage = h.messages.find(item => item.message.action === "reload");
    h.emitEmbed({ requestId: failureMessage.message.requestId, error: "Action failed" });
    await rejection;
});

test("manual config sends cannot inherit an agent action request ID", async () => {
    const h = createHarness();
    await openAgentPanel(h);
    const action = h.callTool("device_lab_action", { action: "tap", x: 30, y: 40 });
    const actionMessage = h.messages.find(item => item.message.action === "tap");

    const count = h.messages.length;
    h.command.run("https://manual.test/");
    assert.equal(h.messages.length, count, "the slash command cannot replace a pending agent run");
    selection(h.render(), "device-lab-device").onChange({ value: "se" });
    const manual = h.messages.at(-1);
    assert.equal(manual.message.config.device, "se");
    assert.equal(manual.message.requestId, undefined);

    const rejection = assert.rejects(action, /preview changed/);
    h.emitEmbed({ requestId: actionMessage.message.requestId, error: "The preview changed during the action." });
    await rejection;
});

test("agent open reconnects an errored panel without rejecting its own request", async () => {
    const h = createHarness();
    const first = h.callTool("device_lab_open", { url });
    await h.flush();
    const firstRejection = assert.rejects(first, /Companion offline/);
    h.emitEmbedStatus("error");
    await firstRejection;

    const retry = h.callTool("device_lab_open", { url });
    let retryState = "pending";
    retry.then(() => { retryState = "fulfilled"; }, () => { retryState = "rejected"; });
    await h.flush();
    assert.equal(h.method("companionStart").length, 2);
    assert.equal(h.embeds.length, 2);
    h.emitEmbed({ ready: true }, "embed-2");
    await h.flush();
    const message = h.messages.find(item => item.id === "embed-2" && item.message.requestId);
    assert.ok(message, "the replacement embed received the new request");
    h.emitEmbed({ requestId: "stale-request", error: "Stale failure" }, "embed-2");
    await h.flush();
    assert.equal(retryState, "pending");
    h.emitEmbed({ busy: false, generation: 0, url, back: false, forward: false }, "embed-2");
    h.emitEmbed({ requestId: message.message.requestId,
        result: { id: "run-2", width: 375, height: 812, mode: "emulate" } }, "embed-2");
    assert.deepEqual(plain(await retry), {
        sessionId, id: "run-2", width: 375, height: 812, mode: "emulate",
    });
});

test("a benchmark timeout releases the panel for another action", async () => {
    const h = createHarness();
    await openAgentPanel(h);
    const benchmark = h.callTool("device_lab_action", { action: "benchmark" });
    assert.ok(h.messages.find(item => item.message.action === "benchmark"));
    await assert.rejects(h.callTool("device_lab_action", { action: "frame" }), /not ready/);

    const rejection = assert.rejects(benchmark, /still working/);
    h.expireDelay(h.delays.length - 1);
    await rejection;
    const retry = h.callTool("device_lab_action", { action: "frame" });
    const frame = h.messages.find(item => item.message.action === "frame");
    assert.ok(frame, "the timed-out benchmark did not leave the panel locked");
    h.emitEmbed({ requestId: frame.message.requestId, result: { overflow: 0 } });
    assert.deepEqual(plain(await retry), { sessionId, action: "frame", result: { overflow: 0 } });
});

test("agent actions fail promptly when no visible panel is ready", async () => {
    const h = createHarness();
    await assert.rejects(h.callTool("device_lab_action", { action: "unknown" }), /Unknown/);
    await assert.rejects(h.callTool("device_lab_action", { action: "tap", x: 30 }), /finite x and y/);
    await assert.rejects(h.callTool("device_lab_action", { action: "frame" }), /not ready/);
    assert.equal(h.opened.length, 0);
    assert.equal(h.messages.length, 0);
});

test("agent requests time out before the Desktop MCP limit and accept a retry", async () => {
    const h = createHarness();
    const opening = h.callTool("device_lab_open", { url });
    const rejection = assert.rejects(opening, /still working/);
    assert.equal(h.delays[0].seconds, 25);
    h.expireDelay();
    await rejection;
    assert.equal(h.delays[0].cancelled, false, "a firing timeout does not cancel itself");

    const retry = h.callTool("device_lab_open", { url });
    const retryRejection = assert.rejects(retry, /panel closed/);
    await h.close();
    await retryRejection;
});

test("agent iOS opening uses only the configured Simulator and never starts setup", async () => {
    const first = { udid: "11111111-1111-1111-1111-111111111111", name: "First" };
    const configured = { udid: "22222222-2222-2222-2222-222222222222", name: "Configured" };
    const h = createHarness({ responses: { simulators: () => ({
        devices: [first, configured], deviceTypes: [], configured: configured.udid,
    }) } });
    const opening = h.callTool("device_lab_open", { url, mode: "ios" });
    await h.flush();
    await h.focus();
    h.emitEmbed({ ready: true });
    await h.flush();
    const message = h.messages.find(item => item.message.requestId);
    assert.equal(message.message.config.simulator, configured.udid);
    assert.equal(message.message.config.device, "mini");
    assert.equal(message.message.config.cpu, 1);
    assert.equal(message.message.config.network, "native");
    assert.equal(h.method("installSimulator").length, 0);
    assert.equal(h.method("installBrowser").length, 0);
    const rejection = assert.rejects(opening, /Stop test/);
    h.emitEmbed({ requestId: message.message.requestId, error: "Stop test" });
    await rejection;
});

test("a rejected explicit UDID does not poison the configured iOS fallback", async () => {
    const configured = { udid: "22222222-2222-2222-2222-222222222222", name: "Configured" };
    const rejected = "33333333-3333-3333-3333-333333333333";
    const h = createHarness({ responses: { simulators: () => ({
        devices: [configured], deviceTypes: [], configured: configured.udid,
    }) } });
    const first = h.callTool("device_lab_open", { url, mode: "ios", simulator: rejected });
    await h.flush();
    h.emitEmbed({ ready: true });
    await h.flush();
    const firstMessage = h.messages.find(item => item.message.requestId);
    assert.equal(firstMessage.message.config.simulator, rejected);
    const firstRejection = assert.rejects(first, /Uninstalled Simulator/);
    h.emitEmbed({ error: "Uninstalled Simulator", busy: false });
    h.emitEmbed({ requestId: firstMessage.message.requestId, error: "Uninstalled Simulator" });
    await firstRejection;

    const retry = h.callTool("device_lab_open", { url, mode: "ios", simulator: "" });
    await h.flush();
    const retryMessage = h.messages.filter(item => item.message.requestId).at(-1);
    assert.equal(retryMessage.message.config.simulator, configured.udid);
    h.emitEmbed({ busy: false, generation: 0, url, back: false, forward: false });
    h.emitEmbed({ requestId: retryMessage.message.requestId,
        result: { id: "run-2", width: 390, height: 844, mode: "ios" } });
    assert.deepEqual(plain(await retry), {
        sessionId, id: "run-2", width: 390, height: 844, mode: "ios",
    });
});

test("reopening during companion startup leaves the replacement companion running", async () => {
    const starting = deferred();
    const h = createHarness({ responses: { companionStart: () => starting.promise } });

    await h.focus();
    assert.equal(h.method("companionStart").length, 1);
    await h.close();
    await h.focus();
    assert.equal(h.method("companionStart").length, 2);

    starting.resolve({ origin });
    await h.flush();

    assert.equal(h.method("companionStop").length, 0);
    assert.equal(h.embeds.length, 1);
    assert.equal(h.embeds[0].url, `${origin}#rune`);
});

test("a stale embed failure cannot stop the replacement companion", async () => {
    const firstEmbed = deferred();
    let creates = 0;
    const h = createHarness({
        createEmbed: () => ++creates === 1 ? firstEmbed.promise : "embed-replacement",
    });

    await h.focus();
    assert.equal(h.embeds.length, 1);
    await h.close();
    await h.focus();
    assert.equal(h.embeds.length, 2);
    const stops = h.method("companionStop").length;

    firstEmbed.reject(Error("Stale embed failed."));
    await h.flush();

    assert.equal(h.method("companionStop").length, stops);
    assert.equal(h.closed.includes("embed-replacement"), false);
});

test("status, rendering, and dismissing Chromium approval never start a download", async () => {
    const h = createHarness({ confirm: false });
    await h.focus();
    h.render(1200);
    h.render(390);
    assert.equal(h.method("installBrowser").length, 0);
    assert.equal(h.confirmations.length, 0);

    await control(h.render(), "device-lab-setup-browser").onPress();
    assert.equal(h.confirmations.length, 1);
    assert.equal(h.method("installBrowser").length, 0);
    assert.equal(h.waits.length, 0);
    assert.equal(control(h.render(), "device-lab-setup-browser").text, "Set up Chromium");
});

test("approved Chromium setup states the download cost, polls, and updates the panel", async () => {
    const h = createHarness({
        confirm: true,
        responses: {
            installBrowser: () => ({ id: "browser-job", state: "running" }),
            browserInstall: () => ({
                id: "browser-job",
                state: "ready",
                browser: { installed: true },
            }),
        },
    });
    await h.focus();
    h.ready(url);

    const installing = control(h.render(), "device-lab-setup-browser").onPress();
    await h.flush();
    assert.equal(h.confirmations.length, 1);
    const confirmation = h.confirmations[0];
    assert.equal(confirmation.title, "Download Chromium for Device emulation?");
    assert.match(confirmation.body, /large Playwright download/);
    assert.match(confirmation.body, /significant network data and disk space/);
    assert.match(confirmation.body, /Nothing downloads without your approval/);
    assert.equal(confirmation.confirmLabel, "Download Chromium");

    const installs = h.method("installBrowser");
    assert.equal(installs.length, 1);
    assert.deepEqual({ ...installs[0].input }, { download: true });
    assert.equal(installs[0].options.server, "local");
    assert.equal(control(h.render(), "device-lab-setup-browser").text, "Cancel Chromium setup");
    assert.equal(h.waits.length, 1);
    assert.equal(h.waits[0].ms, 1);

    await h.releaseWait();
    await installing;
    assert.equal(h.method("browserInstall").length, 1);
    assert.deepEqual({ ...h.method("browserInstall")[0].input }, { id: "browser-job" });
    assert.equal(control(h.render(), "device-lab-setup-browser"), undefined);
    assert.equal(h.messages.filter(entry => entry.message.run === true).length, 1);
    assert.ok(h.toasts.some(toast => toast.kind === "info" && /Chromium is ready/.test(toast.message)));
});

test("Chromium automatic cleanup excludes manual cancellation until it settles", async () => {
    const cancellation = deferred();
    let cancel = () => cancellation.promise;
    const h = createHarness({
        confirm: true,
        responses: {
            installBrowser: () => ({ id: "browser-job", state: "running" }),
            browserInstall: () => { throw Error("Chromium polling failed."); },
            cancelBrowserInstall: () => cancel(),
        },
    });
    await h.focus();

    const installing = control(h.render(), "device-lab-setup-browser").onPress();
    await h.flush();
    await h.releaseWait();
    assert.equal(h.method("cancelBrowserInstall").length, 1);
    assert.equal(control(h.render(), "device-lab-setup-browser").disabled, true);
    await control(h.render(), "device-lab-setup-browser").onPress();
    assert.equal(h.method("cancelBrowserInstall").length, 1);

    cancellation.reject(Error("Cancellation failed."));
    await installing;
    assert.equal(control(h.render(), "device-lab-setup-browser").text, "Cancel Chromium setup");
    assert.equal(control(h.render(), "device-lab-setup-browser").disabled, false);
    assert.ok(h.toasts.some(toast => toast.kind === "error" && toast.message === "Chromium polling failed."));

    cancel = () => ({ id: "browser-job", state: "error" });
    await control(h.render(), "device-lab-setup-browser").onPress();
    assert.equal(h.method("cancelBrowserInstall").length, 2);
    assert.equal(control(h.render(), "device-lab-setup-browser").text, "Set up Chromium");
});

test("manual Chromium cancellation stays busy and a missing job releases retry", async () => {
    const cancellation = deferred();
    let cancel = () => cancellation.promise;
    const h = createHarness({
        confirm: true,
        responses: {
            installBrowser: () => ({ id: "browser-job", state: "running" }),
            cancelBrowserInstall: () => cancel(),
        },
    });
    await h.focus();

    const installing = control(h.render(), "device-lab-setup-browser").onPress();
    await h.flush();
    const cancelling = control(h.render(), "device-lab-setup-browser").onPress();
    await h.flush();
    assert.equal(h.method("cancelBrowserInstall").length, 1);
    assert.equal(control(h.render(), "device-lab-setup-browser").disabled, true);
    assert.equal(control(h.render(), "device-lab-mode").disabled, true);

    cancellation.reject(Error("Cancellation failed."));
    await cancelling;
    assert.equal(control(h.render(), "device-lab-setup-browser").text, "Cancel Chromium setup");
    assert.equal(control(h.render(), "device-lab-setup-browser").disabled, false);
    assert.equal(control(h.render(), "device-lab-mode").disabled, true);

    cancel = () => ({ ok: false, json: { type: "job-not-found", message: "Chromium installation job not found." } });
    await control(h.render(), "device-lab-setup-browser").onPress();
    await h.releaseWait();
    await installing;
    assert.deepEqual(h.method("cancelBrowserInstall").map(call => ({ ...call.input })), [
        { id: "browser-job" }, { id: "browser-job" },
    ]);
    assert.equal(control(h.render(), "device-lab-setup-browser").text, "Set up Chromium");
    assert.equal(control(h.render(), "device-lab-mode").disabled, false);
});

test("cancelling a pending Chromium start cancels its late job and ignores a ready result", async () => {
    const start = deferred();
    const h = createHarness({
        confirm: true,
        responses: { installBrowser: () => start.promise },
    });
    await h.focus();
    h.ready(url);

    const installing = control(h.render(), "device-lab-setup-browser").onPress();
    await h.flush();
    assert.equal(h.method("installBrowser").length, 1);
    const cancelling = control(h.render(), "device-lab-setup-browser");
    assert.equal(cancelling.text, "Cancel Chromium setup");
    await cancelling.onPress();
    assert.equal(h.method("cancelBrowserInstall").length, 0);

    start.resolve({ id: "late-browser-job", state: "ready", browser: { installed: true } });
    await installing;
    await h.flush();
    const cancellations = h.method("cancelBrowserInstall");
    assert.equal(cancellations.length, 1);
    assert.deepEqual({ ...cancellations[0].input }, { id: "late-browser-job" });
    assert.equal(h.method("browserInstall").length, 0);
    assert.equal(control(h.render(), "device-lab-setup-browser").text, "Set up Chromium");
    assert.equal(h.messages.some(entry => entry.message.run === true), false);
    assert.equal(h.toasts.some(toast => /Chromium is ready/.test(toast.message)), false);
});

test("a failed late Chromium cleanup retains the job for retry", async () => {
    const start = deferred();
    let cancelFails = true;
    const h = createHarness({
        confirm: true,
        responses: {
            installBrowser: () => start.promise,
            cancelBrowserInstall: () => {
                if (cancelFails) throw Error("Late cancellation failed.");
                return { id: "late-browser-job", state: "error" };
            },
        },
    });
    await h.focus();

    const installing = control(h.render(), "device-lab-setup-browser").onPress();
    await h.flush();
    await control(h.render(), "device-lab-setup-browser").onPress();
    assert.equal(control(h.render(), "device-lab-setup-browser").disabled, true);
    assert.equal(control(h.render(), "device-lab-mode").disabled, true);

    start.resolve({ id: "late-browser-job", state: "running" });
    await installing;
    assert.equal(h.method("cancelBrowserInstall").length, 1);
    assert.equal(control(h.render(), "device-lab-setup-browser").text, "Cancel Chromium setup");
    assert.equal(control(h.render(), "device-lab-setup-browser").disabled, false);
    assert.equal(control(h.render(), "device-lab-mode").disabled, true);
    assert.ok(h.toasts.some(toast => toast.message === "Late cancellation failed."));

    cancelFails = false;
    await control(h.render(), "device-lab-setup-browser").onPress();
    assert.equal(h.method("cancelBrowserInstall").length, 2);
    assert.equal(control(h.render(), "device-lab-setup-browser").text, "Set up Chromium");
    assert.equal(control(h.render(), "device-lab-mode").disabled, false);
});

test("cancelling Chromium polling stops before another poll and does not run", async () => {
    const h = createHarness({
        confirm: true,
        responses: {
            installBrowser: () => ({ id: "browser-job", state: "running" }),
            browserInstall: () => ({
                id: "browser-job",
                state: "ready",
                browser: { installed: true },
            }),
        },
    });
    await h.focus();
    h.ready(url);

    const installing = control(h.render(), "device-lab-setup-browser").onPress();
    await h.flush();
    assert.equal(h.waits.length, 1);
    await control(h.render(), "device-lab-setup-browser").onPress();
    assert.deepEqual({ ...h.method("cancelBrowserInstall")[0].input }, { id: "browser-job" });

    await h.releaseWait();
    await installing;
    assert.equal(h.method("browserInstall").length, 0);
    assert.equal(control(h.render(), "device-lab-setup-browser").text, "Set up Chromium");
    assert.equal(h.messages.some(entry => entry.message.run === true), false);
    assert.equal(h.toasts.some(toast => /Chromium is ready/.test(toast.message)), false);
});

function startSimulatorSetup(h) {
    const button = control(h.render(), "device-lab-create-simulator");
    if (button) return button.onPress();
    return selection(h.render(), "device-lab-ios-device").onChange({ value: "__create" });
}

test("cancelling iOS polling stops before another poll and does not run", async () => {
    const inventory = {
        devices: [],
        deviceTypes: [{ identifier: iosDeviceType, name: "iPhone 16 Pro" }],
        configured: null,
    };
    const h = createHarness({
        confirm: true,
        select: iosDeviceType,
        responses: {
            simulators: () => inventory,
            installSimulator: () => ({ id: "ios-job", state: "running" }),
            simulatorInstall: () => ({
                id: "ios-job",
                state: "ready",
                device: { udid: "UDID-1", name: "iPhone 16 Pro" },
            }),
        },
    });
    await h.focus();
    control(h.render(), "device-lab-mode").onPress();
    await h.flush();

    const installing = startSimulatorSetup(h);
    await h.flush();
    assert.equal(h.waits.length, 1);
    await control(h.render(), "device-lab-cancel-ios").onPress();
    assert.deepEqual({ ...h.method("cancelSimulatorInstall")[0].input }, { id: "ios-job" });

    await h.releaseWait();
    await installing;
    assert.equal(h.method("simulatorInstall").length, 0);
    assert.equal(control(h.render(), "device-lab-create-simulator").text, "Create Simulator…");
    assert.equal(h.messages.some(entry => entry.message.run === true), false);
});

test("superseded mode inventory cannot affect a newer iOS setup", async () => {
    for (const outcome of ["resolve", "reject"]) {
        const stale = deferred();
        let inventories = 0;
        const h = createHarness({
            confirm: true,
            select: iosDeviceType,
            responses: {
                simulators: () => ++inventories === 1 ? stale.promise : {
                    devices: [], deviceTypes: [{ identifier: iosDeviceType, name: "iPhone 16 Pro" }], configured: null,
                },
                installSimulator: () => ({ id: "ios-job", state: "running" }),
            },
        });
        await h.focus();
        h.ready(url);
        control(h.render(), "device-lab-mode").onPress();
        await h.flush();
        const installing = startSimulatorSetup(h);
        await h.flush();
        assert.equal(h.method("installSimulator").length, 1, outcome);
        const messages = h.messages.length;

        if (outcome === "resolve") stale.resolve({ devices: [], deviceTypes: [], configured: null });
        else stale.reject(Error("Stale inventory failed."));
        await h.flush();

        assert.equal(h.messages.length, messages, outcome);
        assert.equal(control(h.render(), "device-lab-cancel-ios").disabled, false, outcome);
        assert.equal(find(node => node.name === "text" && node.args[0] === "Stale inventory failed.", h.render()), undefined, outcome);

        await control(h.render(), "device-lab-cancel-ios").onPress();
        await h.releaseWait();
        await installing;
    }
});

test("a stale Simulator selection cannot start a preview during setup", async () => {
    const selected = deferred();
    const first = { udid: "UDID-1", name: "First Simulator" };
    const second = { udid: "UDID-2", name: "Second Simulator" };
    const inventory = {
        devices: [first, second],
        deviceTypes: [{ identifier: iosDeviceType, name: "iPhone 16 Pro" }],
        configured: first.udid,
    };
    const h = createHarness({
        confirm: true,
        select: iosDeviceType,
        responses: {
            simulators: () => inventory,
            selectSimulator: () => selected.promise,
            installSimulator: () => ({ id: "ios-job", state: "running" }),
        },
    });
    await h.focus();
    h.ready(url);
    control(h.render(), "device-lab-mode").onPress();
    await h.flush();
    h.emitEmbed({ busy: false });
    h.messages.length = 0;
    selection(h.render(), "device-lab-ios-device").onChange({ value: second.udid });
    await h.flush();
    const installing = startSimulatorSetup(h);
    await h.flush();
    const messages = h.messages.length;

    selected.resolve(second);
    await h.flush();

    assert.equal(h.messages.length, messages);
    assert.equal(control(h.render(), "device-lab-cancel-ios").disabled, false);
    await control(h.render(), "device-lab-cancel-ios").onPress();
    await h.releaseWait();
    await installing;
});

test("iOS automatic cleanup excludes manual cancellation until it settles", async () => {
    const inventory = {
        devices: [],
        deviceTypes: [{ identifier: iosDeviceType, name: "iPhone 16 Pro" }],
        configured: null,
    };
    const cancellation = deferred();
    let cancel = () => cancellation.promise;
    const h = createHarness({
        confirm: true,
        select: iosDeviceType,
        responses: {
            simulators: () => inventory,
            installSimulator: () => ({ id: "ios-job", state: "running" }),
            simulatorInstall: () => { throw Error("Simulator polling failed."); },
            cancelSimulatorInstall: () => cancel(),
        },
    });
    await h.focus();
    control(h.render(), "device-lab-mode").onPress();
    await h.flush();

    const installing = startSimulatorSetup(h);
    await h.flush();
    await h.releaseWait();
    assert.equal(h.method("cancelSimulatorInstall").length, 1);
    assert.equal(control(h.render(), "device-lab-cancel-ios").disabled, true);
    await control(h.render(), "device-lab-cancel-ios").onPress();
    assert.equal(h.method("cancelSimulatorInstall").length, 1);

    cancellation.reject(Error("Cancellation failed."));
    await installing;
    assert.equal(control(h.render(), "device-lab-cancel-ios").text, "Cancel setup");
    assert.equal(control(h.render(), "device-lab-cancel-ios").disabled, false);
    assert.ok(h.toasts.some(toast => toast.kind === "error" && toast.message === "Simulator polling failed."));

    cancel = () => ({ id: "ios-job", state: "error" });
    await control(h.render(), "device-lab-cancel-ios").onPress();
    assert.equal(h.method("cancelSimulatorInstall").length, 2);
    assert.equal(control(h.render(), "device-lab-create-simulator").text, "Create Simulator…");
});

test("a failed late iOS cleanup retains the job for retry", async () => {
    const start = deferred();
    const inventory = {
        devices: [],
        deviceTypes: [{ identifier: iosDeviceType, name: "iPhone 16 Pro" }],
        configured: null,
    };
    let cancelFails = true;
    const h = createHarness({
        confirm: true,
        select: iosDeviceType,
        responses: {
            simulators: () => inventory,
            installSimulator: () => start.promise,
            cancelSimulatorInstall: () => {
                if (cancelFails) throw Error("Late iOS cancellation failed.");
                return { id: "late-ios-job", state: "error" };
            },
        },
    });
    await h.focus();
    control(h.render(), "device-lab-mode").onPress();
    await h.flush();

    const installing = startSimulatorSetup(h);
    await h.flush();
    await control(h.render(), "device-lab-cancel-ios").onPress();
    start.resolve({ id: "late-ios-job", state: "running" });
    await installing;

    assert.equal(h.method("cancelSimulatorInstall").length, 1);
    assert.equal(control(h.render(), "device-lab-cancel-ios").text, "Cancel setup");
    assert.equal(control(h.render(), "device-lab-cancel-ios").disabled, false);
    assert.equal(control(h.render(), "device-lab-mode").disabled, true);
    assert.equal(h.method("simulatorInstall").length, 0);

    cancelFails = false;
    await control(h.render(), "device-lab-cancel-ios").onPress();
    assert.equal(h.method("cancelSimulatorInstall").length, 2);
    assert.equal(control(h.render(), "device-lab-create-simulator").text, "Create Simulator…");
    assert.equal(control(h.render(), "device-lab-mode").disabled, false);
});

test("a cancelled setup cannot apply a stale Simulator inventory", async () => {
    const delayed = deferred();
    const original = { udid: "UDID-OLD", name: "Original Simulator" };
    const replacement = { udid: "UDID-NEW", name: "Replacement Simulator" };
    const type = { identifier: iosDeviceType, name: "iPhone 16 Pro" };
    let requests = 0;
    const h = createHarness({
        select: iosDeviceType,
        responses: {
            simulators: () => ++requests === 1
                ? { devices: [original], deviceTypes: [type], configured: original.udid }
                : delayed.promise,
        },
    });
    await h.focus();
    control(h.render(), "device-lab-mode").onPress();
    await h.flush();
    assert.equal(selection(h.render(), "device-lab-ios-device").value, original.udid);

    const installing = startSimulatorSetup(h);
    await h.flush();
    await control(h.render(), "device-lab-cancel-ios").onPress();
    delayed.resolve({ devices: [replacement], deviceTypes: [type], configured: replacement.udid });
    await installing;

    assert.equal(selection(h.render(), "device-lab-ios-device").value, original.udid);
    assert.equal(h.method("installSimulator").length, 0);
    assert.equal(selection(h.render(), "device-lab-ios-device").disabled, false);
});

test("iOS setup selects a model, confirms the runtime cost, and polls installation", async () => {
    const inventory = {
        devices: [{ udid: "UDID-1", name: "iPhone 16 Pro", runtimeName: "iOS 27.3", deviceTypeIdentifier: iosDeviceType }],
        deviceTypes: [{ identifier: iosDeviceType, name: "iPhone 16 Pro" }],
        configured: "UDID-1",
    };
    const h = createHarness({
        confirm: true,
        select: iosDeviceType,
        responses: {
            simulators: () => inventory,
            installSimulator: () => ({ id: "ios-job", state: "running" }),
            simulatorInstall: () => ({
                id: "ios-job",
                state: "ready",
                device: { udid: "UDID-1", name: "iPhone 16 Pro" },
            }),
        },
    });
    await h.focus();
    control(h.render(), "device-lab-mode").onPress();
    await h.flush();

    const installing = startSimulatorSetup(h);
    await h.flush();
    assert.equal(h.selections.length, 1);
    assert.equal(h.selections[0].title, "Create a Simulator");
    assert.deepEqual(Array.from(h.selections[0].options, option => ({ ...option })), [
        { value: iosDeviceType, label: "iPhone 16 Pro" },
    ]);
    assert.equal(h.confirmations.length, 1);
    assert.equal(h.confirmations[0].title, "Create iPhone 16 Pro?");
    assert.match(h.confirmations[0].body, /large iOS runtime will be downloaded/);
    const installs = h.method("installSimulator");
    assert.equal(installs.length, 1);
    assert.deepEqual({ ...installs[0].input }, { deviceType: iosDeviceType, download: true });
    assert.equal(h.waits.length, 1);

    await h.releaseWait();
    await installing;
    assert.deepEqual({ ...h.method("simulatorInstall")[0].input }, { id: "ios-job" });
    assert.equal(selection(h.render(), "device-lab-ios-device").value, "UDID-1");
    assert.ok(h.toasts.some(toast => toast.kind === "info" && /iPhone 16 Pro is ready/.test(toast.message)));
    assert.equal(h.method("installBrowser").length, 0);
});

test("the Simulator picker is one list and reuses an existing Device Lab model", async () => {
    const existing = {
        udid: "UDID-DEVICE-LAB", name: "Device Lab — iPhone 16 Pro", runtimeName: "iOS 27.3",
        deviceTypeIdentifier: iosDeviceType,
    };
    const other = {
        udid: "UDID-OTHER", name: "iPhone SE", runtimeName: "iOS 27.3",
        deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-SE-3rd-generation",
    };
    const inventory = {
        devices: [existing, other],
        deviceTypes: [
            { identifier: iosDeviceType, name: "iPhone 16 Pro" },
            { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-SE-3rd-generation", name: "iPhone SE" },
        ],
        configured: existing.udid,
    };
    const h = createHarness({
        confirm: true,
        select: iosDeviceType,
        responses: {
            simulators: () => inventory,
            installSimulator: () => ({ id: "ios-job", state: "ready", device: existing }),
        },
    });
    await h.focus();
    control(h.render(), "device-lab-mode").onPress();
    await h.flush();

    const picker = selection(h.render(), "device-lab-ios-device");
    assert.deepEqual(Array.from(picker.options, option => ({ ...option })), [
        { value: "", label: "Choose Simulator" },
        { value: existing.udid, label: "iPhone 16 Pro (Device Lab) · iOS 27.3" },
        { value: other.udid, label: "iPhone SE · iOS 27.3" },
        { value: "__create", label: "Create Simulator…" },
    ]);
    assert.equal(control(h.render(), "device-lab-create-simulator"), undefined, "the create action lives in the picker");
    assert.equal(control(h.render(), "device-lab-setup-ios"), undefined, "no separate setup button");

    const installing = startSimulatorSetup(h);
    await h.flush();
    assert.deepEqual(Array.from(h.selections[0].options, option => ({ ...option })), [
        { value: iosDeviceType, label: "iPhone 16 Pro · already set up" },
        { value: "com.apple.CoreSimulator.SimDeviceType.iPhone-SE-3rd-generation", label: "iPhone SE" },
    ]);
    assert.equal(h.confirmations[0].title, "Use iPhone 16 Pro?");
    assert.match(h.confirmations[0].body, /already set up/);
    await installing;
    assert.equal(selection(h.render(), "device-lab-ios-device").value, existing.udid);
});

test("native status without a panel reports an empty idle snapshot without RPC", async () => {
    const h = createHarness();
    const result = plain(await h.callTool("device_lab_action", { action: "status" }));

    assert.equal(result.sessionId, sessionId);
    assert.equal(result.action, "status");
    assert.equal(result.result.config, null);
    assert.equal(result.result.ready, false);
    assert.equal(result.result.live, false);
    assert.equal(result.result.pending, false);
    assert.equal(result.result.installing, false);
    assert.equal(result.result.browserInstalling, false);
    assert.equal(result.result.browserInstalled, null);
    assert.equal(result.result.browserJob, null);
    assert.equal(result.result.simulatorJob, null);
    assert.deepEqual(result.result.simulators, []);
    assert.deepEqual(result.result.deviceTypes, []);
    assert.equal(h.calls.length, 0);
    assert.equal(h.opened.length, 0);
});

test("native setup validation rejects missing approval, invalid iOS arguments, and wrong modes without setup RPC", async () => {
    const h = createHarness({
        responses: {
            simulators: () => ({
                devices: [],
                deviceTypes: [{ identifier: iosDeviceType, name: "iPhone 16 Pro" }],
                configured: "",
            }),
        },
    });
    await h.focus();
    h.calls.length = 0;

    await assert.rejects(h.callTool("device_lab_action", { action: "setup_chromium" }),
        /Explicit Chromium download approval/);
    await assert.rejects(h.callTool("device_lab_action", { action: "setup_chromium", download: false }),
        /Explicit Chromium download approval/);
    await assert.rejects(h.callTool("device_lab_action", {
        action: "setup_ios", deviceType: iosDeviceType, download: true,
    }), /Switch to iOS Simulator mode/);
    assert.equal(h.calls.length, 0);

    const mode = plain(await h.callTool("device_lab_action", {
        action: "configure", setting: "mode", value: "ios",
    }));
    assert.equal(mode.result.config.mode, "ios");
    await h.flush();
    h.calls.length = 0;

    await assert.rejects(h.callTool("device_lab_action", { action: "setup_chromium", download: true }),
        /Switch to Device emulation/);
    await assert.rejects(h.callTool("device_lab_action", {
        action: "setup_ios", deviceType: "iPhone-16-Pro", download: true,
    }), /Apple deviceType identifier/);
    await assert.rejects(h.callTool("device_lab_action", {
        action: "setup_ios", deviceType: iosDeviceType,
    }), /explicit download boolean/);
    await assert.rejects(h.callTool("device_lab_action", {
        action: "setup_ios", deviceType: iosDeviceType, download: "true",
    }), /explicit download boolean/);

    assert.equal(h.calls.length, 0, "rejected setup actions perform no RPC");
    assert.equal(h.confirmations.length, 0);
    assert.equal(h.selections.length, 0);
});

test("native configure validates settings, changes bare and mode, and selects a Simulator by RPC", async () => {
    const configured = { udid: "UDID-CONFIGURED", name: "Configured Simulator" };
    const selected = { udid: "UDID-SELECTED", name: "Selected Simulator" };
    const selection = deferred();
    const h = createHarness({
        responses: {
            simulators: () => ({
                devices: [configured, selected],
                deviceTypes: [{ identifier: iosDeviceType, name: "iPhone 16 Pro" }],
                configured: configured.udid,
            }),
            selectSimulator: () => selection.promise,
        },
    });
    await h.focus();
    h.calls.length = 0;

    await assert.rejects(h.callTool("device_lab_action", {
        action: "configure", setting: "unknown", value: true,
    }), /Unknown Device Lab setting/);
    await assert.rejects(h.callTool("device_lab_action", {
        action: "configure", setting: "bare", value: "yes",
    }), /Invalid bare setting/);
    await assert.rejects(h.callTool("device_lab_action", {
        action: "configure", setting: "mode", value: "android",
    }), /Invalid mode setting/);
    await assert.rejects(h.callTool("device_lab_action", {
        action: "configure", setting: "simulator", value: selected.udid,
    }), /Switch to iOS Simulator mode/);
    assert.equal(h.calls.length, 0, "invalid configuration performs no RPC");

    for (const [setting, value] of [
        ["bare", true], ["device", "se"], ["cpu", 4], ["network", "4g"], ["landscape", true],
    ]) {
        const result = plain(await h.callTool("device_lab_action", {
            action: "configure", setting, value,
        }));
        assert.equal(result.result.config[setting], value);
    }
    assert.equal(h.messages.length, 0, "configuring an unready panel does not start a preview");

    const mode = plain(await h.callTool("device_lab_action", {
        action: "configure", setting: "mode", value: "ios",
    }));
    assert.equal(mode.result.config.mode, "ios");
    assert.equal(mode.result.config.device, "mini");
    assert.equal(mode.result.config.cpu, 1);
    assert.equal(mode.result.config.network, "native");
    assert.equal(mode.result.config.landscape, false);
    assert.equal(mode.result.config.bare, true);
    await h.flush();
    assert.equal(h.method("simulators").length, 1);

    for (const [setting, value] of [
        ["device", "se"], ["cpu", 4], ["network", "4g"], ["landscape", true],
    ]) {
        await assert.rejects(h.callTool("device_lab_action", {
            action: "configure", setting, value,
        }), /apply only to Device emulation/);
    }
    assert.equal(h.method("simulators").length, 1, "rejected iOS settings perform no RPC");
    assert.equal(h.method("selectSimulator").length, 0);
    assert.equal(h.messages.length, 0, "rejected iOS settings do not start a preview");

    await assert.rejects(h.callTool("device_lab_action", {
        action: "configure", setting: "simulator", value: "x".repeat(37),
    }), /Invalid simulator setting/);
    const changed = plain(await h.callTool("device_lab_action", {
        action: "configure", setting: "simulator", value: selected.udid,
    }));
    assert.equal(changed.result.config.simulator, selected.udid);
    await h.flush();
    const selections = h.method("selectSimulator");
    assert.equal(selections.length, 1);
    assert.deepEqual({ ...selections[0].input }, { udid: selected.udid });
    selection.resolve({});
    await h.flush();
    assert.equal(h.messages.length, 0, "Simulator selection does not start an unready preview");

    await h.callTool("device_lab_action", { action: "configure", setting: "mode", value: "emulate" });
    const switched = plain(await h.callTool("device_lab_action", {
        action: "configure", setting: "mode", value: "ios",
    }));
    assert.equal(switched.result.config.simulator, "", "mode changes clear the previous explicit UDID");
    await h.flush();
    const status = plain(await h.callTool("device_lab_action", { action: "status" }));
    assert.equal(status.result.config.simulator, configured.udid, "iOS mode uses the configured Simulator");
    assert.equal(h.method("simulators").length, 2);
    assert.equal(h.messages.length, 0, "mode changes do not start an unready preview");
    assert.equal(h.confirmations.length, 0);
    assert.equal(h.selections.length, 0);
});

test("native close disposes the same embed and companion and closes its Layout panel", async () => {
    const h = createHarness();
    await h.focus();
    assert.equal(h.embeds.length, 1);

    const result = plain(await h.callTool("device_lab_action", { action: "close" }));
    await h.flush();
    assert.deepEqual(result, { sessionId, action: "close", result: { closed: true } });
    assert.deepEqual(h.closed, ["embed-1"]);
    assert.deepEqual(plain(h.closedPanels), [{ id: "simulation", props: { sessionId } }]);
    const stops = h.method("companionStop");
    assert.equal(stops.length, 1);
    assert.deepEqual({ ...stops[0].input }, { sessionId });

    const status = plain(await h.callTool("device_lab_action", { action: "status" }));
    assert.equal(status.result.config, null);
    assert.ok(find(node => node.name === "text" && node.args[0] === "Connecting…", h.render()));
    assert.equal(h.closed.length, 1, "status does not close the embed again");
    assert.equal(h.closedPanels.length, 1, "status does not close the Layout panel again");
});

test("screenshot actions return an MCP PNG with metadata in text", async () => {
    const h = createHarness();
    await openAgentPanel(h);
    const pending = h.callTool("device_lab_action", { action: "screenshot" });
    const message = h.messages.find(item => item.message.action === "screenshot");
    assert.ok(message, "screenshot reached the visible embed");
    h.emitEmbed({ requestId: message.message.requestId, result: {
        image: "cG5nLWZpeHR1cmU=", name: "device-lab.png", width: 390, height: 844,
        url: "https://example.com/", generation: 3, mode: "emulate",
    } });

    const result = await pending;
    assert.deepEqual(Object.keys(result).sort(), ["image", "mimeType", "text"]);
    assert.equal(result.image, "cG5nLWZpeHR1cmU=");
    assert.equal(result.mimeType, "image/png");
    assert.deepEqual(JSON.parse(result.text), {
        sessionId, action: "screenshot", name: "device-lab.png", width: 390, height: 844,
        url: "https://example.com/", generation: 3, mode: "emulate",
    });
});

test("MCP Chromium setup returns before its RPC, renders progress, and polls to ready", async () => {
    const start = deferred();
    let polls = 0;
    const h = createHarness({
        responses: {
            agentInstallBrowser: () => start.promise,
            browserInstall: () => ++polls === 1 ? {
                id: "browser-job",
                state: "running",
                progress: { phase: "downloading", percent: 73, detail: "73%" },
            } : {
                id: "browser-job",
                state: "ready",
                browser: { installed: true },
            },
        },
    });
    await h.focus();
    h.calls.length = 0;

    const pending = h.callTool("device_lab_action", { action: "setup_chromium", download: true });
    let setupState = "pending";
    pending.then(() => { setupState = "fulfilled"; }, () => { setupState = "rejected"; });
    await h.flush();
    assert.equal(setupState, "fulfilled", "setup returns while agentInstallBrowser is pending");
    const initial = plain(await pending);
    assert.equal(initial.result.browserInstalling, true);
    assert.equal(initial.result.browserJob.progress.phase, "waiting-approval");
    const setupTask = h.spawned.at(-1);
    assert.equal(setupTask.state, "pending");

    const installs = h.method("agentInstallBrowser");
    assert.equal(installs.length, 1);
    assert.deepEqual({ ...installs[0].input }, { sessionId, download: true, agent: "lead" });
    assert.equal(installs[0].options.server, "local");
    assert.equal(installs[0].options.directory, "/workspace");
    assert.equal(h.method("installBrowser").length, 0);
    assert.equal(h.confirmations.length, 0);
    assert.equal(h.selections.length, 0);

    start.resolve({
        id: "browser-job",
        state: "running",
        progress: { phase: "downloading", percent: 42, detail: "42%" },
    });
    await h.flush();
    assert.equal(h.waits.length, 1);
    let status = plain(await h.callTool("device_lab_action", { action: "status" }));
    assert.equal(status.result.browserInstalling, true);
    assert.equal(status.result.browserJob.id, "browser-job");
    assert.deepEqual(status.result.browserJob.progress, { phase: "downloading", percent: 42, detail: "42%" });
    let tree = h.render();
    let bar = find(node => node.name === "progressBar"
        && node.args[0]?.label === "Chromium download progress", tree)?.args[0];
    assert.equal(bar.value, 42);
    assert.equal(bar.max, 100);
    assert.ok(find(node => node.name === "text" && node.args[0] === "Chromium · Downloading · 42%", tree));
    assert.ok(find(node => node.name === "text" && node.args[0] === "42%", tree));

    await h.releaseWait(0);
    assert.equal(h.method("browserInstall").length, 1);
    assert.equal(h.waits.length, 2);
    status = plain(await h.callTool("device_lab_action", { action: "status" }));
    assert.equal(status.result.browserJob.progress.percent, 73);
    tree = h.render();
    bar = find(node => node.name === "progressBar"
        && node.args[0]?.label === "Chromium download progress", tree)?.args[0];
    assert.equal(bar.value, 73);
    assert.ok(find(node => node.name === "text" && node.args[0] === "Chromium · Downloading · 73%", tree));

    await h.releaseWait(1);
    await setupTask.promise;
    assert.equal(h.method("browserInstall").length, 2);
    assert.deepEqual({ ...h.method("browserInstall")[0].input }, { id: "browser-job" });
    status = plain(await h.callTool("device_lab_action", { action: "status" }));
    assert.equal(status.result.browserInstalling, false);
    assert.equal(status.result.browserCancelling, false);
    assert.equal(status.result.browserInstalled, true);
    assert.equal(status.result.browserJob.state, "ready");
    assert.equal(find(node => node.name === "progressBar"
        && node.args[0]?.label === "Chromium download progress", h.render()), undefined);
    assert.ok(h.toasts.some(toast => toast.kind === "info" && /Chromium is ready/.test(toast.message)));
    assert.equal(h.messages.length, 0, "setup does not start a preview on an unready panel");
});

test("MCP Chromium cancellation reports cancelling and cancelled status and stops polling", async () => {
    const cancellation = deferred();
    const h = createHarness({
        responses: {
            agentInstallBrowser: () => ({
                id: "browser-job",
                state: "running",
                progress: { phase: "downloading", percent: 42, detail: "42%" },
            }),
            browserInstall: () => ({ id: "browser-job", state: "ready", browser: { installed: true } }),
            cancelBrowserInstall: () => cancellation.promise,
        },
    });
    await h.focus();
    await h.callTool("device_lab_action", { action: "setup_chromium", download: true });
    await h.flush();
    const setupTask = h.spawned.at(-1);
    assert.equal(h.waits.length, 1);

    const cancelling = h.callTool("device_lab_action", { action: "cancel_chromium_setup" });
    let cancelState = "pending";
    cancelling.then(() => { cancelState = "fulfilled"; }, () => { cancelState = "rejected"; });
    await h.flush();
    assert.equal(cancelState, "pending", "cancellation waits for its RPC");
    let status = plain(await h.callTool("device_lab_action", { action: "status" }));
    assert.equal(status.result.browserInstalling, true);
    assert.equal(status.result.browserCancelling, true);
    assert.equal(status.result.browserJob.progress.phase, "cancelling");
    const tree = h.render();
    const bar = find(node => node.name === "progressBar"
        && node.args[0]?.label === "Chromium download progress", tree)?.args[0];
    assert.equal(bar.value, 42);
    assert.ok(find(node => node.name === "text" && node.args[0] === "Chromium · Cancelling · 42%", tree));
    assert.ok(find(node => node.name === "text" && node.args[0] === "Cancelling…", tree));
    assert.deepEqual({ ...h.method("cancelBrowserInstall")[0].input }, { id: "browser-job" });

    cancellation.resolve({});
    const result = plain(await cancelling);
    assert.equal(result.result.browserInstalling, false);
    assert.equal(result.result.browserCancelling, false);
    assert.equal(result.result.browserJob.state, "error");
    assert.equal(result.result.browserJob.error, "Chromium setup cancelled.");
    assert.equal(result.result.browserJob.progress.phase, "cancelled");
    await h.releaseWait(0);
    await setupTask.promise;
    assert.equal(h.method("browserInstall").length, 0, "the released wait cannot poll a cancelled job");
    status = plain(await h.callTool("device_lab_action", { action: "status" }));
    assert.equal(status.result.browserJob.progress.phase, "cancelled");
    assert.equal(h.confirmations.length, 0);
    assert.equal(h.selections.length, 0);
});

test("MCP iOS setup honors explicit download booleans, renders progress, and selects the ready device", async () => {
    for (const download of [true, false]) {
        const start = deferred();
        const device = { udid: `UDID-IOS-${download}`, name: `iPhone ${download}` };
        const type = { identifier: iosDeviceType, name: "iPhone 16 Pro" };
        let installed = false;
        const h = createHarness({
            responses: {
                simulators: () => ({
                    devices: installed ? [device] : [],
                    deviceTypes: [type],
                    configured: installed ? device.udid : "",
                }),
                agentInstallSimulator: () => start.promise,
                simulatorInstall: () => {
                    installed = true;
                    return { id: "ios-job", state: "ready", device };
                },
            },
        });
        await h.focus();
        await h.callTool("device_lab_action", {
            action: "configure", setting: "mode", value: "ios",
        });
        await h.flush();
        h.calls.length = 0;

        const pending = h.callTool("device_lab_action", {
            action: "setup_ios", deviceType: iosDeviceType, download,
        });
        let setupState = "pending";
        pending.then(() => { setupState = "fulfilled"; }, () => { setupState = "rejected"; });
        await h.flush();
        assert.equal(setupState, "fulfilled", `download=${download} returns while its RPC is pending`);
        const initial = plain(await pending);
        assert.equal(initial.result.installing, true);
        assert.equal(initial.result.simulatorJob.state, "running");
        const setupTask = h.spawned.at(-1);
        assert.equal(setupTask.state, "pending");

        const installs = h.method("agentInstallSimulator");
        assert.equal(installs.length, 1);
        assert.deepEqual({ ...installs[0].input }, { sessionId, deviceType: iosDeviceType, download, agent: "lead" });
        assert.equal(installs[0].options.server, "local");
        assert.equal(installs[0].options.directory, "/workspace");
        assert.equal(h.method("installSimulator").length, 0);
        assert.equal(h.confirmations.length, 0, `download=${download} needs no confirmation dialog`);
        assert.equal(h.selections.length, 0, `download=${download} needs no model dialog`);

        const phase = download ? "downloading" : "creating";
        const detail = download ? "42%" : "Creating Simulator";
        start.resolve({
            id: "ios-job",
            state: "running",
            progress: { phase, percent: 42, detail },
        });
        await h.flush();
        assert.equal(h.waits.length, 1);
        let status = plain(await h.callTool("device_lab_action", { action: "status" }));
        assert.equal(status.result.installing, true);
        assert.equal(status.result.simulatorJob.id, "ios-job");
        assert.deepEqual(status.result.simulatorJob.progress, { phase, percent: 42, detail });
        const tree = h.render();
        const bar = find(node => node.name === "progressBar"
            && node.args[0]?.label === "iOS download progress", tree)?.args[0];
        assert.equal(bar.value, 42);
        assert.equal(bar.max, 100);
        const label = download ? "Downloading" : "Creating Simulator";
        assert.ok(find(node => node.name === "text" && node.args[0] === `iOS · ${label} · 42%`, tree));
        assert.ok(find(node => node.name === "text" && node.args[0] === detail, tree));

        await h.releaseWait(0);
        await setupTask.promise;
        assert.equal(h.method("simulatorInstall").length, 1);
        assert.deepEqual({ ...h.method("simulatorInstall")[0].input }, { id: "ios-job" });
        status = plain(await h.callTool("device_lab_action", { action: "status" }));
        assert.equal(status.result.installing, false);
        assert.equal(status.result.installCancelling, false);
        assert.equal(status.result.simulatorJob.state, "ready");
        assert.equal(status.result.config.mode, "ios");
        assert.equal(status.result.config.simulator, device.udid, `download=${download} selects the ready device`);
        assert.deepEqual(status.result.simulators, [device]);
        assert.ok(h.toasts.some(toast => toast.kind === "info" && toast.message === `${device.name} is ready.`));
        assert.equal(h.messages.length, 0, `download=${download} does not start an unready preview`);
    }
});

test("MCP iOS cancellation reports progress status and prevents a stale ready device selection", async () => {
    const cancellation = deferred();
    const device = { udid: "UDID-STALE", name: "Stale Simulator" };
    const h = createHarness({
        responses: {
            simulators: () => ({
                devices: [],
                deviceTypes: [{ identifier: iosDeviceType, name: "iPhone 16 Pro" }],
                configured: "",
            }),
            agentInstallSimulator: () => ({
                id: "ios-job",
                state: "running",
                progress: { phase: "creating", percent: 42, detail: "Creating Simulator" },
            }),
            simulatorInstall: () => ({ id: "ios-job", state: "ready", device }),
            cancelSimulatorInstall: () => cancellation.promise,
        },
    });
    await h.focus();
    await h.callTool("device_lab_action", {
        action: "configure", setting: "mode", value: "ios",
    });
    await h.flush();
    await h.callTool("device_lab_action", {
        action: "setup_ios", deviceType: iosDeviceType, download: false,
    });
    await h.flush();
    const setupTask = h.spawned.at(-1);
    assert.equal(h.waits.length, 1);

    const cancelling = h.callTool("device_lab_action", { action: "cancel_ios_setup" });
    let cancelState = "pending";
    cancelling.then(() => { cancelState = "fulfilled"; }, () => { cancelState = "rejected"; });
    await h.flush();
    assert.equal(cancelState, "pending", "cancellation waits for its RPC");
    let status = plain(await h.callTool("device_lab_action", { action: "status" }));
    assert.equal(status.result.installing, true);
    assert.equal(status.result.installCancelling, true);
    assert.equal(status.result.simulatorJob.progress.phase, "cancelling");
    const tree = h.render();
    const bar = find(node => node.name === "progressBar"
        && node.args[0]?.label === "iOS download progress", tree)?.args[0];
    assert.equal(bar.value, 42);
    assert.ok(find(node => node.name === "text" && node.args[0] === "iOS · Cancelling · 42%", tree));
    assert.ok(find(node => node.name === "text" && node.args[0] === "Cancelling…", tree));
    assert.deepEqual({ ...h.method("cancelSimulatorInstall")[0].input }, { id: "ios-job" });

    cancellation.resolve({});
    const result = plain(await cancelling);
    assert.equal(result.result.installing, false);
    assert.equal(result.result.installCancelling, false);
    assert.equal(result.result.simulatorJob.state, "error");
    assert.equal(result.result.simulatorJob.error, "iOS setup cancelled.");
    assert.equal(result.result.simulatorJob.progress.phase, "cancelled");
    await h.releaseWait(0);
    await setupTask.promise;
    assert.equal(h.method("simulatorInstall").length, 0, "the released wait cannot poll a cancelled job");
    status = plain(await h.callTool("device_lab_action", { action: "status" }));
    assert.equal(status.result.simulatorJob.progress.phase, "cancelled");
    assert.equal(status.result.config.simulator, "", "a stale ready result cannot select its device");
    assert.equal(h.confirmations.length, 0);
    assert.equal(h.selections.length, 0);
});
