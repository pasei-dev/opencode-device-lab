import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseBplist, serializeBplist } from "bplist-lossless";
import { waitForSafariLoad } from "./wir.js";

async function inspectorSocket(t, accept) {
    const directory = await mkdtemp(join(tmpdir(), "w-"));
    const socketPath = join(directory, "s");
    const connections = new Set();
    const peers = [];
    const server = createServer(socket => {
        const peer = { closed: false, closePromise: null };
        peer.closePromise = new Promise(resolve => {
            socket.once("close", () => {
                peer.closed = true;
                connections.delete(socket);
                resolve();
            });
        });
        connections.add(socket);
        peers.push(peer);
        accept(socket);
    });
    t.after(async () => {
        for (const socket of connections) socket.destroy();
        if (server.listening) {
            const closed = once(server, "close");
            server.close();
            await closed;
        }
        await rm(directory, { recursive: true, force: true });
    });
    server.listen(socketPath);
    await once(server, "listening");
    return {
        socketPath,
        async assertClosed() {
            assert.ok(peers.length > 0, "inspector peer did not connect");
            let timer;
            try {
                const closed = await Promise.race([
                    Promise.all(peers.map(peer => peer.closePromise)).then(() => true),
                    new Promise(resolve => {
                        timer = setTimeout(() => resolve(false), 1000);
                    }),
                ]);
                assert.ok(closed && peers.every(peer => peer.closed), "inspector peer did not close within 1 second");
            } finally {
                clearTimeout(timer);
            }
        },
    };
}

async function rejectedWithin(promise) {
    let timer;
    const expired = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("waitForSafariLoad did not settle within 5 seconds.")), 5000);
    });
    try {
        return await Promise.race([
            promise.then(
                () => { throw Error("waitForSafariLoad resolved instead of rejecting."); },
                error => error,
            ),
            expired,
        ]);
    } finally {
        clearTimeout(timer);
    }
}

const targetUrl = "http://example.com/";

function fakePage(id, url, timeOrigin, options = {}) {
    return { id, url, ready: "complete", visibility: "visible", timeOrigin, ...options };
}

function pageKey(page) {
    return `PID:1:${page.id}`;
}

async function load(inspector, navigate, { timeout = 250, signal } = {}) {
    try {
        return await waitForSafariLoad({
            socketPath: inspector.socketPath,
            url: targetUrl,
            navigate,
            timeout,
            signal,
        });
    } finally {
        await inspector.assertClosed();
    }
}

function frame(message) {
    const payload = Buffer.from(serializeBplist(message));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(payload.length);
    return Buffer.concat([header, payload]);
}

function send(socket, selector, argument = {}) {
    socket.write(frame({ __selector: selector, __argument: argument }));
}

async function fakeInspector(t, pages) {
    const events = [];
    const inspector = await inspectorSocket(t, socket => {
        let buffer = Buffer.alloc(0);
        const pageFor = argument => {
            const id = String(argument.WIRPageIdentifierKey);
            const page = pages.find(candidate => String(candidate.id) === id);
            assert.ok(page, `unexpected page identifier ${id}`);
            return page;
        };
        const sendData = (argument, message, sourcePage) => {
            const outerArgument = {
                WIRApplicationIdentifierKey: argument.WIRApplicationIdentifierKey,
                WIRDestinationKey: argument.WIRSenderKey,
                WIRMessageDataKey: Buffer.from(JSON.stringify(message)),
            };
            if (message.method || message.id !== undefined) {
                events.push({
                    type: message.method ? "data" : "ack",
                    at: Date.now(),
                    key: sourcePage ? pageKey(sourcePage) : undefined,
                    destinationId: outerArgument.WIRDestinationKey,
                    method: message.method,
                    id: message.id,
                    innerId: message.method === "Target.dispatchMessageFromTarget" ? JSON.parse(message.params.message).id : undefined,
                    targetId: message.params?.targetInfo?.targetId ?? message.params?.targetId,
                    oldTargetId: message.params?.oldTargetId,
                    newTargetId: message.params?.newTargetId,
                    hasPageIdentifier: Object.hasOwn(outerArgument, "WIRPageIdentifierKey"),
                });
            }
            send(socket, "_rpc_applicationSentData:", outerArgument);
        };
        const handle = message => {
            const selector = message?.__selector;
            const argument = message?.__argument ?? {};
            if (selector === "_rpc_getConnectedApplications:") {
                send(socket, "_rpc_reportConnectedApplicationList:", {
                    WIRApplicationDictionaryKey: {
                        "PID:1": { WIRApplicationBundleIdentifierKey: "com.apple.mobilesafari" },
                    },
                });
            } else if (selector === "_rpc_forwardGetListing:") {
                const keys = pages.map(pageKey);
                events.push({ type: "listing", at: Date.now(), keys });
                const listing = {};
                for (const page of pages) {
                    listing[String(page.id)] = {
                        WIRPageIdentifierKey: page.id,
                        WIRURLKey: page.listingUrl ?? page.url,
                        WIRTypeKey: "WIRTypeWebPage",
                    };
                }
                send(socket, "_rpc_applicationSentListing:", {
                    WIRApplicationIdentifierKey: "PID:1",
                    WIRListingKey: listing,
                });
            } else if (selector === "_rpc_forwardSocketSetup:") {
                const page = pageFor(argument);
                const targetId = page.targetId ?? `target-${page.id}`;
                events.push({
                    type: "setup",
                    at: Date.now(),
                    key: pageKey(page),
                    targetId,
                    senderId: argument.WIRSenderKey,
                });
                page.onSetup?.({ argument, sendData, page, targetId });
                if (page.holdSetup) return;
                sendData(argument, {
                    method: "Target.targetCreated",
                    params: { targetInfo: { targetId } },
                }, page);
                page.onTargetCreated?.({ argument, sendData });
            } else if (selector === "_rpc_forwardSocketData:") {
                const page = pageFor(argument);
                const data = argument.WIRSocketDataKey;
                const outer = JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
                assert.equal(outer.method, "Target.sendMessageToTarget");
                const targetId = outer.params.targetId;
                const message = JSON.parse(outer.params.message);
                if (message.method !== "Runtime.evaluate") return;
                const event = {
                    at: Date.now(),
                    key: pageKey(page),
                    targetId,
                    outerId: outer.id,
                    id: message.id,
                };
                const respond = result => {
                    sendData(argument, { id: outer.id, result: {} }, page);
                    const dispatchTargetId = page.onDispatch?.(targetId, message) ?? targetId;
                    sendData(argument, {
                        method: "Target.dispatchMessageFromTarget",
                        params: {
                            targetId: dispatchTargetId,
                            message: JSON.stringify({ id: message.id, result }),
                        },
                    }, page);
                };
                const expression = message.params?.expression ?? "";
                if (expression.startsWith("location.href = ")) {
                    const url = JSON.parse(expression.slice("location.href = ".length));
                    events.push({ type: "navigate", ...event, url });
                    page.onNavigate?.(url, page);
                    respond({ result: { value: null } });
                    return;
                }
                events.push({ type: "state", ...event, expression });
                page.onState?.(page);
                if (page.holdState) return;
                const value = {
                    ready: page.ready,
                    href: page.url,
                    visibility: page.visibility,
                };
                if (page.timeOrigin !== undefined) value.timeOrigin = page.timeOrigin;
                respond({ result: { value } });
            }
        };
        socket.on("data", chunk => {
            buffer = Buffer.concat([buffer, chunk]);
            while (buffer.length >= 4) {
                const length = buffer.readUInt32BE(0);
                if (buffer.length < length + 4) return;
                const payload = buffer.subarray(4, length + 4);
                buffer = buffer.subarray(length + 4);
                handle(parseBplist(payload));
            }
        });
    });
    return Object.assign(inspector, { pages, events });
}

test("rejects and cleans up when the inspector never sends an application listing", async t => {
    const inspector = await inspectorSocket(t, socket => socket.on("data", () => {}));
    let navigated = false;
    const error = await rejectedWithin(load(inspector, () => { navigated = true; }));
    assert.equal(error.message, "Safari inspector application listing timed out.");
    assert.equal(navigated, false);
});

test("rejects and cleans up when the inspector disconnects", async t => {
    const inspector = await inspectorSocket(t, socket => {
        socket.once("data", () => socket.destroy());
    });
    let navigated = false;
    const error = await rejectedWithin(load(inspector, () => { navigated = true; }));
    assert.ok(error instanceof Error);
    assert.equal(navigated, false);
});

function onlyNavigation(inspector) {
    const navigations = inspector.events.filter(event => event.type === "navigate");
    assert.equal(navigations.length, 1);
    return navigations[0];
}

function stateEventsAfter(inspector, navigation) {
    const index = inspector.events.indexOf(navigation);
    assert.ok(index >= 0);
    const states = inspector.events.slice(index + 1).filter(event => event.type === "state");
    assert.ok(states.length > 0);
    return states;
}

test("cold start creates a page externally then navigates the attached page", async t => {
    const pages = [];
    const blank = fakePage(1, "about:blank", 1, {
        onNavigate(url) {
            assert.equal(url, targetUrl);
            blank.url = url;
            blank.timeOrigin = Date.now();
        },
    });
    const inspector = await fakeInspector(t, pages);
    let externalNavigations = 0;
    const state = await load(inspector, () => {
        externalNavigations += 1;
        pages.push(blank);
    }, { timeout: 1500 });
    assert.equal(externalNavigations, 1);
    assert.equal(state.href, targetUrl);
    assert.equal(state.timeOrigin, blank.timeOrigin);
    assert.notEqual(state.timeOrigin, 1);
    const navigation = onlyNavigation(inspector);
    assert.equal(navigation.key, pageKey(blank));
    assert.equal(navigation.targetId, "target-1");
    assert.equal(navigation.url, targetUrl);
});

test("accepts a selected page redirect with a fresh origin and final href", async t => {
    const finalHref = "https://example.com/redirected/";
    let freshOrigin;
    const page = fakePage(1, targetUrl, 101, {
        onNavigate(url) {
            assert.equal(url, targetUrl);
            page.url = finalHref;
            freshOrigin = Date.now();
            page.timeOrigin = freshOrigin;
        },
    });
    const inspector = await fakeInspector(t, [page]);
    let externalNavigations = 0;
    const state = await load(inspector, () => { externalNavigations += 1; });
    assert.equal(externalNavigations, 0);
    assert.equal(state.href, finalHref);
    assert.equal(state.timeOrigin, freshOrigin);
    assert.notEqual(state.timeOrigin, 101);
    const navigation = onlyNavigation(inspector);
    assert.equal(navigation.key, pageKey(page));
    assert.equal(navigation.targetId, "target-1");
    assert.equal(navigation.url, targetUrl);
});

test("continues past an unresponsive hidden matching tab to a visible tab", async t => {
    const pageA = fakePage(1, targetUrl, 101, {
        visibility: "hidden",
        holdState: true,
        targetId: "target-A",
    });
    const finalHref = "https://example.com/from-b/";
    let freshOrigin;
    const pageB = fakePage(2, targetUrl, 102, {
        targetId: "target-B",
        onNavigate(url) {
            assert.equal(url, targetUrl);
            pageB.url = finalHref;
            pageB.ready = "complete";
            pageB.visibility = "visible";
            freshOrigin = Date.now();
            pageB.timeOrigin = freshOrigin;
        },
    });
    const inspector = await fakeInspector(t, [pageA, pageB]);
    let externalNavigations = 0;
    const state = await load(inspector, () => { externalNavigations += 1; }, { timeout: 4500 });
    assert.equal(externalNavigations, 0);
    const aProbe = inspector.events.find(event => event.type === "state" && event.key === pageKey(pageA));
    assert.ok(aProbe);
    assert.equal(aProbe.targetId, "target-A");
    assert.ok(inspector.events.some(event =>
        event.type === "state" && event.key === pageKey(pageB) && event.targetId === "target-B"));
    const navigation = onlyNavigation(inspector);
    assert.equal(navigation.key, pageKey(pageB));
    assert.equal(navigation.targetId, "target-B");
    assert.equal(navigation.url, targetUrl);
    assert.equal(state.href, finalHref);
    assert.equal(state.timeOrigin, freshOrigin);
    assert.notEqual(state.timeOrigin, 102);
    assert.ok(freshOrigin >= navigation.at);
    assert.equal(state.ready, "complete");
    assert.equal(state.visibility, "visible");
});

test("continues past a hidden matching tab that never completes target setup", async t => {
    const pageA = fakePage(1, targetUrl, 101, {
        visibility: "hidden",
        holdSetup: true,
        targetId: "target-A",
    });
    const finalHref = "https://example.com/from-setup-b/";
    let freshOrigin;
    const pageB = fakePage(2, targetUrl, 102, {
        targetId: "target-B",
        onNavigate(url) {
            assert.equal(url, targetUrl);
            pageB.url = finalHref;
            pageB.ready = "complete";
            pageB.visibility = "visible";
            freshOrigin = Date.now();
            pageB.timeOrigin = freshOrigin;
        },
    });
    const inspector = await fakeInspector(t, [pageA, pageB]);
    let externalNavigations = 0;
    const state = await load(inspector, () => { externalNavigations += 1; }, { timeout: 4500 });
    assert.equal(externalNavigations, 0);
    const aSetup = inspector.events.find(event => event.type === "setup" && event.key === pageKey(pageA));
    assert.ok(aSetup);
    assert.equal(aSetup.targetId, "target-A");
    assert.equal(inspector.events.some(event =>
        event.type === "data" && event.key === pageKey(pageA) && event.method === "Target.targetCreated"), false);
    assert.equal(inspector.events.some(event => event.type === "state" && event.key === pageKey(pageA)), false);
    assert.ok(inspector.events.some(event =>
        event.type === "state" && event.key === pageKey(pageB) && event.targetId === "target-B"));
    const navigation = onlyNavigation(inspector);
    assert.equal(navigation.key, pageKey(pageB));
    assert.equal(navigation.targetId, "target-B");
    assert.equal(navigation.url, targetUrl);
    assert.equal(state.href, finalHref);
    assert.equal(state.timeOrigin, freshOrigin);
    assert.notEqual(state.timeOrigin, 102);
    assert.ok(freshOrigin >= navigation.at);
    assert.equal(state.ready, "complete");
    assert.equal(state.visibility, "visible");
});

test("rejects a delayed targetCreated sent to the previous sender", async t => {
    let heldA;
    const pageA = fakePage(1, targetUrl, 101, {
        visibility: "hidden",
        holdSetup: true,
        targetId: "target-A",
        onSetup({ argument, sendData }) {
            heldA = { argument, sendData };
        },
    });
    const finalHref = "https://example.com/from-sender-b/";
    let freshOrigin;
    const pageB = fakePage(2, targetUrl, 102, {
        targetId: "target-B",
        onSetup() {
            assert.ok(heldA);
            heldA.sendData(heldA.argument, {
                method: "Target.targetCreated",
                params: { targetInfo: { targetId: "target-A" } },
            }, pageA);
        },
        onNavigate(url) {
            assert.equal(url, targetUrl);
            pageB.url = finalHref;
            pageB.ready = "complete";
            pageB.visibility = "visible";
            freshOrigin = Date.now();
            pageB.timeOrigin = freshOrigin;
        },
    });
    const inspector = await fakeInspector(t, [pageA, pageB]);
    let externalNavigations = 0;
    const state = await load(inspector, () => { externalNavigations += 1; }, { timeout: 4500 });
    assert.equal(externalNavigations, 0);
    const aSetup = inspector.events.find(event => event.type === "setup" && event.key === pageKey(pageA));
    const bSetup = inspector.events.find(event => event.type === "setup" && event.key === pageKey(pageB));
    assert.ok(aSetup);
    assert.ok(bSetup);
    assert.notEqual(aSetup.senderId, bSetup.senderId);
    const delayedEvents = inspector.events.filter(event =>
        event.type === "data" && event.key === pageKey(pageA) &&
        event.method === "Target.targetCreated" && event.targetId === "target-A");
    assert.equal(delayedEvents.length, 1);
    const delayed = delayedEvents[0];
    assert.equal(delayed.destinationId, aSetup.senderId);
    assert.notEqual(delayed.destinationId, bSetup.senderId);
    assert.equal(delayed.hasPageIdentifier, false);
    const bCreatedIndex = inspector.events.findIndex(event =>
        event.type === "data" && event.key === pageKey(pageB) &&
        event.method === "Target.targetCreated" && event.targetId === "target-B");
    assert.ok(bCreatedIndex >= 0);
    assert.equal(inspector.events.indexOf(delayed) + 1, bCreatedIndex);
    const navigation = onlyNavigation(inspector);
    assert.equal(navigation.key, pageKey(pageB));
    assert.equal(navigation.targetId, "target-B");
    assert.equal(navigation.url, targetUrl);
    const bCalls = inspector.events.filter(event =>
        event.key === pageKey(pageB) && (event.type === "state" || event.type === "navigate"));
    assert.ok(bCalls.some(event => event.type === "state"));
    assert.ok(bCalls.every(event => event.targetId === "target-B"));
    assert.equal(bCalls.some(event => event.targetId === "target-A"), false);
    assert.equal(state.href, finalHref);
    assert.equal(state.timeOrigin, freshOrigin);
    assert.notEqual(state.timeOrigin, 102);
    assert.ok(freshOrigin >= navigation.at);
    assert.equal(state.ready, "complete");
    assert.equal(state.visibility, "visible");
});

test("ignores a stale provisional target from the previously attached page", async t => {
    const pageA = fakePage(1, targetUrl, 101, { visibility: "hidden", targetId: "target-A" });
    let freshOrigin;
    const pageB = fakePage(2, "http://visible.example/", 102, {
        targetId: "target-B",
        onTargetCreated({ argument, sendData }) {
            sendData(argument, {
                method: "Target.didCommitProvisionalTarget",
                params: { oldTargetId: "target-A", newTargetId: "stale-target" },
            }, pageA);
        },
        onNavigate(url) {
            assert.equal(url, targetUrl);
            pageB.url = targetUrl;
            freshOrigin = Date.now();
            pageB.timeOrigin = freshOrigin;
        },
    });
    const inspector = await fakeInspector(t, [pageA, pageB]);
    let externalNavigations = 0;
    const state = await load(inspector, () => { externalNavigations += 1; });
    assert.equal(externalNavigations, 0);
    assert.equal(state.href, targetUrl);
    assert.equal(state.timeOrigin, freshOrigin);
    assert.notEqual(state.timeOrigin, 102);
    const setups = inspector.events.filter(event => event.type === "setup");
    assert.deepEqual(setups.map(event => event.key), [pageKey(pageA), pageKey(pageB)]);
    const staleEvents = inspector.events.filter(event =>
        event.type === "data" && event.method === "Target.didCommitProvisionalTarget" && event.newTargetId === "stale-target");
    assert.equal(staleEvents.length, 1);
    assert.equal(staleEvents[0].key, pageKey(pageA));
    assert.equal(staleEvents[0].oldTargetId, "target-A");
    assert.equal(staleEvents[0].hasPageIdentifier, false);
    const createdIndex = inspector.events.findIndex(event =>
        event.type === "data" && event.key === pageKey(pageB) &&
        event.method === "Target.targetCreated" && event.targetId === "target-B");
    assert.ok(createdIndex >= 0);
    assert.equal(inspector.events.indexOf(staleEvents[0]), createdIndex + 1);
    const navigation = onlyNavigation(inspector);
    assert.equal(navigation.key, pageKey(pageB));
    assert.equal(navigation.targetId, "target-B");
    assert.ok(freshOrigin >= navigation.at);
    const calls = inspector.events.filter(event =>
        event.key === pageKey(pageB) && (event.type === "state" || event.type === "navigate"));
    assert.ok(calls.some(event => event.type === "state"));
    assert.ok(calls.some(event => event.type === "navigate"));
    assert.ok(calls.every(event => event.targetId === "target-B"));
    assert.equal(calls.some(event => event.targetId === "stale-target"), false);
    assert.ok(stateEventsAfter(inspector, navigation).every(event =>
        event.key === pageKey(pageB) && event.targetId === "target-B"));
});

test("ignores a dispatched inner response with a mismatched target ID", async t => {
    let mismatchNext = true;
    const page = fakePage(1, targetUrl, 101, {
        onDispatch(targetId) {
            if (!mismatchNext) return targetId;
            mismatchNext = false;
            return "stale-target";
        },
        onNavigate() {
            page.timeOrigin = Date.now();
        },
    });
    const inspector = await fakeInspector(t, [page]);
    let externalNavigations = 0;
    const error = await rejectedWithin(load(inspector, () => { externalNavigations += 1; }));
    assert.equal(error.message, "Runtime.evaluate timed out.");
    assert.equal(externalNavigations, 0);
    assert.equal(inspector.events.some(event => event.type === "navigate"), false);
    assert.equal(mismatchNext, false);
    const stateEvent = inspector.events.find(event => event.type === "state");
    assert.ok(stateEvent);
    const ackIndex = inspector.events.findIndex(event =>
        event.type === "ack" && event.key === pageKey(page) && event.id === stateEvent.outerId);
    assert.ok(ackIndex >= 0);
    const dispatchIndex = inspector.events.findIndex(event =>
        event.type === "data" && event.method === "Target.dispatchMessageFromTarget" && event.targetId === "stale-target");
    assert.equal(dispatchIndex, ackIndex + 1);
    assert.equal(inspector.events[dispatchIndex].innerId, stateEvent.id);
    assert.equal(inspector.events[dispatchIndex].hasPageIdentifier, false);
});

test("rejects a fresh about:blank placeholder on the selected page", async t => {
    let freshOrigin;
    const page = fakePage(1, targetUrl, 101, {
        onNavigate() {
            page.url = "about:blank";
            freshOrigin = Date.now();
            page.timeOrigin = freshOrigin;
        },
    });
    const inspector = await fakeInspector(t, [page]);
    let externalNavigations = 0;
    const error = await rejectedWithin(load(inspector, () => { externalNavigations += 1; }));
    assert.match(error.message, /^Safari did not finish loading within \d+ seconds/);
    assert.equal(externalNavigations, 0);
    const navigation = onlyNavigation(inspector);
    assert.equal(navigation.key, pageKey(page));
    assert.ok(freshOrigin >= navigation.at);
    assert.ok(stateEventsAfter(inspector, navigation).every(event => event.key === pageKey(page)));
    assert.equal(page.url, "about:blank");
    assert.equal(page.timeOrigin, freshOrigin);
    assert.equal(page.ready, "complete");
    assert.equal(page.visibility, "visible");
});

test("baselines every matching stale tab before navigating only the selected tab", async t => {
    const pages = [101, 102].map((timeOrigin, index) => fakePage(index + 1, targetUrl, timeOrigin));
    const inspector = await fakeInspector(t, pages);
    let externalNavigations = 0;
    const error = await rejectedWithin(load(inspector, () => { externalNavigations += 1; }));
    assert.match(error.message, /^Safari did not finish loading within \d+ seconds/);
    assert.equal(externalNavigations, 0);
    const navigation = onlyNavigation(inspector);
    const selectedKey = pageKey(pages[0]);
    assert.equal(navigation.key, selectedKey);
    const navigationIndex = inspector.events.indexOf(navigation);
    const beforeStates = inspector.events.slice(0, navigationIndex).filter(event => event.type === "state");
    for (const page of pages)
        assert.ok(beforeStates.some(event => event.key === pageKey(page)), `missing baseline for ${pageKey(page)}`);
    assert.ok(beforeStates.filter(event => event.key === selectedKey).length >= 2);
    assert.ok(stateEventsAfter(inspector, navigation).every(event => event.key === selectedKey));
    assert.deepEqual(pages.map(page => page.timeOrigin), [101, 102]);
});

test("selects an evaluated visible tab over a hidden actual match and ignores a fresh unrelated tab", async t => {
    const hidden = fakePage(1, targetUrl, 101, { visibility: "hidden" });
    const unrelated = fakePage(3, "http://unrelated.example/", 103);
    const visible = fakePage(2, "http://visible.example/", 102, {
        listingUrl: targetUrl,
        onNavigate() {
            visible.url = targetUrl;
            delete visible.timeOrigin;
            unrelated.url = "http://unrelated.example/fresh";
            unrelated.timeOrigin = Date.now();
            unrelated.ready = "complete";
            unrelated.visibility = "visible";
        },
    });
    const inspector = await fakeInspector(t, [hidden, visible, unrelated]);
    let externalNavigations = 0;
    const error = await rejectedWithin(load(inspector, () => { externalNavigations += 1; }));
    assert.match(error.message, /^Safari did not finish loading within \d+ seconds/);
    assert.equal(externalNavigations, 0);
    const navigation = onlyNavigation(inspector);
    assert.equal(navigation.key, pageKey(visible));
    assert.notEqual(navigation.key, pageKey(hidden));
    const navigationIndex = inspector.events.indexOf(navigation);
    const beforeStates = inspector.events.slice(0, navigationIndex).filter(event => event.type === "state");
    assert.ok(beforeStates.some(event => event.key === pageKey(hidden)));
    assert.ok(beforeStates.some(event => event.key === pageKey(visible)));
    const afterStates = stateEventsAfter(inspector, navigation);
    assert.ok(afterStates.every(event => event.key === pageKey(visible)));
    assert.equal(afterStates.some(event => event.key === pageKey(unrelated)), false);
    assert.ok(unrelated.timeOrigin >= navigation.at);
    assert.equal(unrelated.url, "http://unrelated.example/fresh");
    assert.equal(unrelated.ready, "complete");
    assert.equal(unrelated.visibility, "visible");
    assert.equal("timeOrigin" in visible, false);
});

test("does not accept a fresh unrelated tab created during selected navigation", async t => {
    const pages = [];
    let unrelated;
    const selected = fakePage(1, targetUrl, 101, {
        onNavigate() {
            selected.ready = "loading";
            unrelated = fakePage(2, "http://unrelated.example/fresh", Date.now());
            pages.push(unrelated);
        },
    });
    pages.push(selected);
    const inspector = await fakeInspector(t, pages);
    let externalNavigations = 0;
    const error = await rejectedWithin(load(inspector, () => { externalNavigations += 1; }, { timeout: 900 }));
    assert.match(error.message, /^Safari did not finish loading within \d+ seconds/);
    assert.equal(externalNavigations, 0);
    const navigation = onlyNavigation(inspector);
    assert.equal(navigation.key, pageKey(selected));
    assert.ok(unrelated);
    assert.ok(unrelated.timeOrigin >= navigation.at);
    const navigationIndex = inspector.events.indexOf(navigation);
    assert.ok(inspector.events.slice(navigationIndex + 1).some(event =>
        event.type === "listing" && event.keys.includes(pageKey(unrelated))));
    const afterStates = stateEventsAfter(inspector, navigation);
    assert.ok(afterStates.every(event => event.key === pageKey(selected)));
    assert.equal(afterStates.some(event => event.key === pageKey(unrelated)), false);
    assert.equal(selected.ready, "loading");
    assert.equal(unrelated.url, "http://unrelated.example/fresh");
    assert.equal(unrelated.ready, "complete");
    assert.equal(unrelated.visibility, "visible");
});

test("rejects a hidden-only fallback before navigation", async t => {
    const page = fakePage(1, targetUrl, 101, { visibility: "hidden" });
    const inspector = await fakeInspector(t, [page]);
    let externalNavigations = 0;
    const error = await rejectedWithin(load(inspector, () => { externalNavigations += 1; }));
    assert.equal(error.message, "Safari did not expose a visible tab.");
    assert.equal(externalNavigations, 0);
    assert.equal(inspector.events.some(event => event.type === "navigate"), false);
});

test("rejects with the abort reason before any navigation", async t => {
    const controller = new AbortController();
    const reason = Error("test cancellation");
    let timer;
    const page = fakePage(1, targetUrl, 101, {
        holdState: true,
        onState() {
            timer = setTimeout(() => controller.abort(reason), 50);
        },
    });
    const inspector = await fakeInspector(t, [page]);
    let externalNavigations = 0;
    let error;
    try {
        error = await rejectedWithin(load(inspector, () => { externalNavigations += 1; }, {
            timeout: 90000,
            signal: controller.signal,
        }));
    } finally {
        clearTimeout(timer);
    }
    assert.equal(error, reason);
    assert.equal(externalNavigations, 0);
    assert.equal(inspector.events.some(event => event.type === "navigate"), false);
    assert.ok(inspector.events.some(event => event.type === "state" && event.key === pageKey(page)));
});
