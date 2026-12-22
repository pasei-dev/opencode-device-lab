import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";

let origin;
function post(data, source = origin) {
    return fetch(`${origin}/api`, {
        method: "POST",
        headers: { origin: source, "content-type": "application/json" },
        body: JSON.stringify(data),
    });
}

async function request(data) {
    const response = await post(data);
    const result = await response.json();
    assert.ok(response.ok, result.error);
    return result;
}

test("isolated mobile runs measure a real page and reject foreign origins", { timeout: 30000 }, async t => {
    const fixture = createServer((req, res) => {
        res.setHeader("Content-Type", "text/html");
        res.end(`<meta name="viewport" content="width=device-width, initial-scale=1">
            <style>body{margin:0}button{width:420px;height:80px}</style>
            <button onclick="this.style.width='200px';document.querySelector('input').focus()">Tap to fix overflow</button>
            <form action="/search"><input name="q"></form>`);
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    t.after(() => fixture.close());
    const server = spawn(process.execPath, ["server.js", "--managed"], {
        stdio: ["pipe", "pipe", "inherit"],
    });
    t.after(() => server.stdin.end());
    const [ready] = await Promise.race([
        once(server.stdout, "data"),
        once(server, "exit").then(() => { throw Error("Device Lab failed to start."); }),
    ]);
    origin = new URL(ready.toString().trim().split(" ").at(-1)).origin;
    const data = {
        action: "run", panel: crypto.randomUUID(), device: "mini", cpu: 4, network: "4g",
        url: `http://127.0.0.1:${fixture.address().port}/`,
    };
    assert.equal((await post(data, "https://example.org")).status, 403);
    assert.equal((await post({ ...data, url: "file:///example" })).status, 400);
    const invalidIOS = await post({
        ...data, panel: crypto.randomUUID(), mode: "ios", device: "pixel", cpu: 1, network: "native",
    });
    assert.equal(invalidIOS.status, 400);
    assert.match((await invalidIOS.json()).error, /Choose Device emulation/);
    const { id, width, height } = await request(data);
    assert.deepEqual([width, height], [375, 812]);
    const frame = () => request({ action: "frame", id });
    const first = await frame();
    assert.equal(first.overflow, 45);
    assert.ok(first.image.startsWith("/9j/"));
    assert.ok(first.ttfb > 0);
    await request({ action: "tap", id, x: 30, y: 30 });
    const second = await frame();
    assert.equal(second.overflow, 0);
    assert.ok(second.fcp > 0);
    await request({ action: "text", id, text: "mini" });
    await request({ action: "key", id, key: "Enter" });
    let search = await frame();
    while (search.url === data.url && !t.signal.aborted) search = await frame();
    assert.equal(search.url, data.url + "search?q=mini");
    assert.equal(search.back, true);
    await request({ action: "back", id });
    assert.equal((await frame()).forward, true);
    await request({ action: "forward", id });
    assert.equal((await frame()).url, search.url);
    const other = await request({ ...data, panel: crypto.randomUUID(), device: "pixel" });
    assert.equal(other.width, 412);
    assert.equal((await frame()).url, search.url);
    const rotated = await request({ ...data, landscape: true, cpu: 1, network: "native" });
    assert.deepEqual([rotated.width, rotated.height], [812, 375]);
    assert.equal((await post({ action: "frame", id })).status, 400);
    const exit = once(server, "exit");
    server.stdin.end();
    assert.equal((await exit)[0], 0);
});

test("manual server reports a busy port without a stack trace", { timeout: 20000 }, async t => {
    const blocker = createServer();
    let owned = false;
    try {
        blocker.listen(41739, "127.0.0.1");
        await once(blocker, "listening");
        owned = true;
    } catch (error) {
        if (error.code !== "EADDRINUSE") throw error;
    }
    t.after(() => {
        if (owned) blocker.close();
    });

    const child = spawn(process.execPath, ["server.js"], { stdio: ["ignore", "pipe", "pipe"] });
    t.after(async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const [code, signal] = await once(child, "exit");
    assert.equal(code, 1, stderr);
    assert.equal(signal, null);
    assert.equal(stdout, "");
    assert.match(stderr, /Device Lab: port 41739 is already in use; stop the other server or use --managed\./);
    assert.doesNotMatch(stderr, /\n\s+at\s/);
});
