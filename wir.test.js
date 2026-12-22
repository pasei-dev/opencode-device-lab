import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { waitForSafariLoad } from "./wir.js";

async function inspectorSocket(t, accept) {
    const directory = await mkdtemp(join(tmpdir(), "w-"));
    const socketPath = join(directory, "s");
    const connections = new Set();
    const server = createServer(socket => {
        connections.add(socket);
        socket.on("close", () => connections.delete(socket));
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
    return socketPath;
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

function load(socketPath, navigate) {
    return waitForSafariLoad({
        socketPath,
        url: "http://example.com/",
        navigate,
        timeout: 250,
    });
}

test("rejects and cleans up when the inspector never sends an application listing", async t => {
    const socketPath = await inspectorSocket(t, socket => socket.on("data", () => {}));
    let navigated = false;
    const error = await rejectedWithin(load(socketPath, () => { navigated = true; }));
    assert.equal(error.message, "Safari inspector application listing timed out.");
    assert.equal(navigated, false);
});

test("rejects and cleans up when the inspector disconnects", async t => {
    const socketPath = await inspectorSocket(t, socket => {
        socket.once("data", () => socket.destroy());
    });
    let navigated = false;
    const error = await rejectedWithin(load(socketPath, () => { navigated = true; }));
    assert.ok(error instanceof Error);
    assert.equal(navigated, false);
});
