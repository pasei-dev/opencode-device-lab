import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createConnection } from "node:net";
import { parseBplist, serializeBplist } from "bplist-lossless";

const safariBundle = "com.apple.mobilesafari";
const maximumFrame = 32 * 1024 * 1024;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const text = value => value === undefined || value === null ? "" : String(value);

function encoded(message) {
    const payload = serializeBplist(message);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(payload.length);
    return Buffer.concat([header, Buffer.from(payload)]);
}

function timeOrigin(state) {
    const value = state?.timeOrigin;
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function webAddress(value) {
    try {
        return ["http:", "https:"].includes(new URL(text(value)).protocol);
    } catch {
        return false;
    }
}

function matchesUrl(value, target) {
    try {
        const page = new URL(text(value));
        return page.origin === target.origin && page.pathname === target.pathname && page.search === target.search && page.hash === target.hash;
    } catch {
        return false;
    }
}

function isWebPage(page) {
    return ["WIRTypeWeb", "WIRTypeWebPage"].includes(text(page.type));
}

class Inspector {
    constructor(socket) {
        this.socket = socket;
        this.connectionId = randomUUID();
        this.senderId = randomUUID();
        this.apps = new Map();
        this.listings = new Map();
        this.listingRequested = new Map();
        this.sawApplications = false;
        this.buffer = Buffer.alloc(0);
        this.closed = false;
        this.error = null;
        this.targetId = null;
        this.attached = null;
        this.nextId = 1;
        this.responses = new Map();
        this.errors = new Map();
        this.wrappers = new Map();
        this.closePromise = null;
        socket.on("data", chunk => this.receive(chunk));
        socket.on("error", error => this.fail(error));
        socket.on("close", () => this.fail(Error("Safari inspector connection closed.")));
        this.send("_rpc_reportIdentifier:");
        this.send("_rpc_getConnectedApplications:");
    }

    fail(error) {
        if (this.closed) return;
        this.closed = true;
        this.error = error;
    }

    send(selector, argument = {}) {
        if (this.closed) throw Error("Safari inspector connection is closed.");
        this.socket.write(encoded({
            __selector: selector,
            __argument: { ...argument, WIRConnectionIdentifierKey: this.connectionId },
        }));
    }

    receive(chunk) {
        if (this.closed) return;
        this.buffer = Buffer.concat([this.buffer, chunk]);
        try {
            while (this.buffer.length >= 4) {
                const length = this.buffer.readUInt32BE(0);
                if (!length || length > maximumFrame) throw Error(`Invalid Safari inspector frame length ${length}.`);
                if (this.buffer.length < length + 4) return;
                const payload = this.buffer.subarray(4, length + 4);
                this.buffer = this.buffer.subarray(length + 4);
                this.handle(parseBplist(payload));
            }
        } catch (error) {
            this.fail(error);
            this.socket.destroy();
        }
    }

    handle(message) {
        const selector = text(message?.__selector);
        const argument = message?.__argument ?? {};
        if (selector === "_rpc_reportConnectedApplicationList:") {
            this.sawApplications = true;
            for (const [appId, raw] of Object.entries(argument.WIRApplicationDictionaryKey ?? {}))
                this.addApp(appId, raw);
        } else if (["_rpc_applicationConnected:", "_rpc_applicationUpdated:"].includes(selector)) {
            this.addApp(text(argument.WIRApplicationIdentifierKey), argument);
        } else if (selector === "_rpc_applicationSentListing:") {
            const appId = text(argument.WIRApplicationIdentifierKey);
            const listing = argument.WIRListingKey ?? {};
            const pages = Object.entries(listing).map(([key, raw]) => ({
                id: raw?.WIRPageIdentifierKey ?? key,
                url: text(raw?.WIRURLKey),
                type: text(raw?.WIRTypeKey),
                title: text(raw?.WIRTitleKey),
            }));
            this.listings.set(appId, pages);
        } else if (selector === "_rpc_applicationSentData:") {
            if (text(argument.WIRDestinationKey) === this.senderId)
                this.handleData(argument.WIRMessageDataKey);
        }
    }

    addApp(appId, raw) {
        if (!appId || !raw || typeof raw !== "object") return;
        this.apps.set(appId, { ...raw, WIRApplicationIdentifierKey: appId });
        if (text(raw.WIRApplicationBundleIdentifierKey) === safariBundle)
            this.requestListing(appId, true);
    }

    requestListing(appId, force = false) {
        const app = this.apps.get(appId);
        if (!app || text(app.WIRApplicationBundleIdentifierKey) !== safariBundle || this.closed) return;
        const now = Date.now();
        if (!force && now - (this.listingRequested.get(appId) ?? 0) < 500) return;
        this.listingRequested.set(appId, now);
        this.send("_rpc_forwardGetListing:", { WIRApplicationIdentifierKey: appId });
    }

    requestListings(force = false) {
        for (const appId of this.apps.keys()) this.requestListing(appId, force);
    }

    pages() {
        const pages = [];
        for (const [appId, listing] of this.listings) {
            const app = this.apps.get(appId);
            if (text(app?.WIRApplicationBundleIdentifierKey) !== safariBundle) continue;
            for (const page of listing) {
                if (!isWebPage(page)) continue;
                pages.push({ ...page, appId, key: `${appId}:${text(page.id)}` });
            }
        }
        return pages;
    }

    handleData(data) {
        if (data instanceof Uint8Array) data = Buffer.from(data).toString("utf8");
        if (typeof data === "string") {
            try {
                data = JSON.parse(data);
            } catch {
                return;
            }
        }
        if (!data || typeof data !== "object") return;
        const method = text(data.method);
        const params = data.params ?? {};
        if (method === "Target.targetCreated") {
            const target = text(params.targetInfo?.targetId);
            if (target && !this.targetId) this.targetId = target;
            return;
        }
        if (method === "Target.didCommitProvisionalTarget") {
            const previous = text(params.oldTargetId);
            const target = text(params.newTargetId);
            if (target && previous === this.targetId) this.targetId = target;
            return;
        }
        if (method === "Target.dispatchMessageFromTarget") {
            if (text(params.targetId) === this.targetId) this.handleData(params.message);
            return;
        }
        if (method) return;
        const ident = data.id;
        if (this.wrappers.has(ident)) {
            const inner = this.wrappers.get(ident);
            this.wrappers.delete(ident);
            if (data.error) this.errors.set(inner, data.error);
            return;
        }
        if (ident === undefined || ident === null) return;
        if (data.error) this.errors.set(ident, data.error);
        else this.responses.set(ident, data);
    }

    async waitFor(predicate, deadline, label) {
        for (;;) {
            const value = predicate();
            if (value) return value;
            if (this.error) throw this.error;
            if (this.closed) throw Error("Safari inspector connection closed.");
            const remaining = deadline - Date.now();
            if (remaining <= 0) throw Error(`${label} timed out.`);
            await pause(Math.min(25, remaining));
        }
    }

    async attach(page, deadline) {
        if (this.attached?.key === page.key && this.targetId) return;
        if (this.attached) {
            this.send("_rpc_forwardDidClose:", {
                WIRApplicationIdentifierKey: this.attached.appId,
                WIRPageIdentifierKey: this.attached.pageId,
                WIRSenderKey: this.senderId,
            });
        }
        // Late messages addressed to the previous attachment must not identify this target.
        this.senderId = randomUUID();
        this.attached = { appId: page.appId, pageId: page.id, key: page.key };
        this.targetId = null;
        this.send("_rpc_forwardSocketSetup:", {
            WIRApplicationIdentifierKey: page.appId,
            WIRPageIdentifierKey: page.id,
            WIRSenderKey: this.senderId,
            WIRAutomaticallyPause: false,
            WIRMessageDataTypeChunkSupportedKey: 0,
        });
        await this.waitFor(() => this.targetId, deadline, "Safari inspector target setup");
    }

    async call(method, params, timeout) {
        const ident = this.nextId;
        this.nextId += 2;
        const inner = { id: ident, method, ...(params === undefined ? {} : { params }) };
        let message = inner;
        let outer;
        if (this.targetId) {
            outer = ident + 1;
            this.wrappers.set(outer, ident);
            message = {
                id: outer,
                method: "Target.sendMessageToTarget",
                params: { targetId: this.targetId, message: JSON.stringify(inner) },
            };
        }
        const argument = {
            WIRApplicationIdentifierKey: this.attached.appId,
            WIRPageIdentifierKey: this.attached.pageId,
            WIRSessionIdentifierKey: this.senderId,
            WIRSenderKey: this.senderId,
            WIRSocketDataKey: Buffer.from(JSON.stringify(message)),
        };
        this.send("_rpc_forwardSocketData:", argument);
        const deadline = Date.now() + timeout;
        try {
            await this.waitFor(() => this.responses.has(ident) || this.errors.has(ident), deadline, method);
            if (this.errors.has(ident)) {
                const error = this.errors.get(ident);
                this.errors.delete(ident);
                throw Error(`${method}: ${text(error.message ?? error)}`);
            }
            const response = this.responses.get(ident);
            this.responses.delete(ident);
            return response.result ?? {};
        } catch (error) {
            this.responses.delete(ident);
            this.errors.delete(ident);
            if (outer !== undefined) this.wrappers.delete(outer);
            throw error;
        }
    }

    async evaluate(deadline) {
        const result = await this.call("Runtime.evaluate", {
            expression: "({ready:document.readyState,href:location.href,visibility:document.visibilityState,timeOrigin:performance.timeOrigin})",
            returnByValue: true,
        }, Math.max(1, Math.min(4000, deadline - Date.now())));
        if (result.exceptionDetails) throw Error("Safari document evaluation failed.");
        return result.result?.value;
    }

    async navigate(url, deadline) {
        const result = await this.call("Runtime.evaluate", {
            expression: `location.href = ${JSON.stringify(url)}`,
            returnByValue: true,
        }, Math.max(1, Math.min(4000, deadline - Date.now())));
        if (result.exceptionDetails) throw Error("Safari navigation failed.");
    }

    async close() {
        if (this.closePromise) return this.closePromise;
        this.closePromise = (async () => {
            if (!this.closed && this.attached) {
                try {
                    this.send("_rpc_forwardDidClose:", {
                        WIRApplicationIdentifierKey: this.attached.appId,
                        WIRPageIdentifierKey: this.attached.pageId,
                        WIRSenderKey: this.senderId,
                    });
                } catch {}
            }
            this.closed = true;
            if (this.socket.destroyed) return;
            const closed = once(this.socket, "close").catch(() => {});
            this.socket.end();
            let timer;
            const expired = new Promise(resolve => {
                timer = setTimeout(resolve, 2000);
            });
            try {
                await Promise.race([closed, expired]);
            } finally {
                clearTimeout(timer);
            }
            this.socket.destroy();
        })();
        return this.closePromise;
    }
}

export async function waitForSafariLoad({ socketPath, url, navigate, timeout = 90000, signal }) {
    const target = new URL(url);
    const deadline = Date.now() + timeout;
    const reason = () => signal?.reason instanceof Error ? signal.reason : Error("Safari inspection cancelled.");
    if (signal?.aborted) throw reason();
    const socket = createConnection({ path: socketPath });
    let inspector;
    let rejectCancellation;
    const cancelled = new Promise((_, reject) => { rejectCancellation = reject; });
    const cancel = () => {
        const error = reason();
        inspector?.fail(error);
        socket.destroy();
        rejectCancellation(error);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
        await Promise.race([once(socket, "connect"), cancelled]);
        inspector = new Inspector(socket);
        await inspector.waitFor(() => inspector.sawApplications, deadline, "Safari inspector application listing");
        inspector.requestListings(true);
        await inspector.waitFor(() => {
            inspector.requestListings();
            const apps = [...inspector.apps.values()].filter(app => text(app.WIRApplicationBundleIdentifierKey) === safariBundle);
            return !apps.length || apps.some(app => inspector.listings.has(text(app.WIRApplicationIdentifierKey)));
        }, Math.min(deadline, Date.now() + 15000), "Safari inspector page listing");

        let pages = inspector.pages();
        if (!pages.length) {
            await Promise.race([
                Promise.resolve().then(() => navigate(signal)),
                cancelled,
            ]);
            await inspector.waitFor(() => {
                inspector.requestListings();
                return inspector.pages().length > 0;
            }, deadline, "Safari inspector page creation");
            pages = inspector.pages();
        }

        const states = new Map();
        const evaluatePage = async page => {
            try {
                // An exploratory tab gets one bounded probe, not the whole navigation deadline.
                const probeDeadline = Math.min(deadline, Date.now() + 4000);
                await inspector.attach(page, probeDeadline);
                const state = await inspector.evaluate(probeDeadline);
                states.set(page.key, state);
                return state;
            } catch (error) {
                if (inspector.error || inspector.closed || Date.now() >= deadline) throw error;
                states.set(page.key, null);
                return null;
            }
        };
        for (const page of pages.filter(page => matchesUrl(page.url, target))) await evaluatePage(page);

        let selected = [...states].find(([key, state]) => {
            const page = pages.find(candidate => candidate.key === key);
            return page && matchesUrl(state?.href, target) && state?.visibility === "visible";
        })?.[0];
        selected ??= [...states].find(([, state]) => state?.visibility === "visible")?.[0];
        if (!selected) {
            for (const page of pages) {
                if (states.has(page.key)) continue;
                const state = await evaluatePage(page);
                if (state?.visibility === "visible") {
                    selected = page.key;
                    break;
                }
            }
        }
        selected ??= [...states].find(([key, state]) => {
            const page = pages.find(candidate => candidate.key === key);
            return page && matchesUrl(state?.href, target);
        })?.[0] ?? pages[0].key;
        const selectedPage = pages.find(page => page.key === selected);
        await inspector.attach(selectedPage, deadline);
        const before = await inspector.evaluate(deadline);
        if (before?.visibility !== "visible") throw Error("Safari did not expose a visible tab.");
        const baselines = new Map();
        for (const [key, state] of states) {
            if (matchesUrl(state?.href, target)) baselines.set(key, timeOrigin(state));
        }
        baselines.set(selected, timeOrigin(before));

        const navigationStarted = Date.now();
        let lastError;
        try {
            await inspector.navigate(target.href, deadline);
        } catch (error) {
            lastError = error;
            if (inspector.error || inspector.closed) throw error;
        }
        while (Date.now() < deadline) {
            if (inspector.error) throw inspector.error;
            if (inspector.closed) throw Error("Safari inspector connection closed.");
            inspector.requestListings();
            const page = inspector.pages().find(candidate => candidate.key === selected) ?? selectedPage;
            try {
                await inspector.attach(page, deadline);
                const state = await inspector.evaluate(deadline);
                const origin = timeOrigin(state);
                if (state?.ready === "complete" && state.visibility === "visible" && webAddress(state.href)
                    && origin !== null && origin >= navigationStarted && origin !== baselines.get(selected))
                    return state;
            } catch (error) {
                lastError = error;
                if (inspector.error || inspector.closed) throw error;
            }
            await pause(Math.min(100, Math.max(1, deadline - Date.now())));
        }
        throw Error(`Safari did not finish loading within ${Math.round(timeout / 1000)} seconds${lastError ? `: ${lastError.message}` : "."}`);
    } finally {
        signal?.removeEventListener("abort", cancel);
        if (inspector) await inspector.close();
        else socket.destroy();
    }
}
