import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { openSafari } from "./ios.js";

const exec = promisify(execFile);

async function assertRedCenter(image) {
    const directory = await mkdtemp(join(tmpdir(), "device-lab-verify-ios-"));
    try {
        const png = join(directory, "frame.png");
        const bmp = join(directory, "frame.bmp");
        await writeFile(png, image);
        await exec("/usr/bin/sips", ["-s", "format", "bmp", png, "--out", bmp]);
        const bitmap = await readFile(bmp);
        assert.equal(bitmap.toString("ascii", 0, 2), "BM");
        assert.equal(bitmap.readUInt16LE(28), 32);
        const offset = bitmap.readUInt32LE(10);
        const width = bitmap.readInt32LE(18);
        const height = Math.abs(bitmap.readInt32LE(22));
        const pixel = offset + (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
        assert.deepEqual([...bitmap.subarray(pixel, pixel + 3)], [0, 0, 255], "Safari did not render the red fixture background");
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

const page = createServer((request, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    response.end('<meta name="viewport" content="width=device-width"><style>html,body{margin:0;min-height:100%;background:#ff0000}h1{color:white}</style><h1>Device Lab</h1><p>Safari on iPhone 13 mini</p>');
});
page.listen(0, "127.0.0.1");
await once(page, "listening");
let safari;
try {
    const url = `http://127.0.0.1:${page.address().port}/`;
    const request = once(page, "request");
    safari = await openSafari(url);
    const [incoming] = await Promise.race([
        request,
        new Promise((_, reject) => {
            setTimeout(() => reject(Error("No Safari request within 30 seconds.")), 30000).unref();
        }),
    ]);
    assert.match(incoming.headers["user-agent"], /iPhone.*Safari/);
    const image = await safari.frame();
    assert.equal(image.readUInt32BE(0), 0x89504e47);
    const width = image.readUInt32BE(16);
    const height = image.readUInt32BE(20);
    assert.ok(width > 900 && height > width);
    await assertRedCenter(image);
    console.log(`Safari requested the local page and rendered its red background. PNG: ${width} × ${height}.`);
} finally {
    page.close();
    page.closeAllConnections();
    await safari?.close();
}
