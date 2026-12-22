import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { openSafari } from "./ios.js";

const page = createServer((request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end('<meta name="viewport" content="width=device-width"><h1>Device Lab</h1><p>Safari on iPhone 13 mini</p>');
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
    console.log(`Safari requested the local page. PNG: ${width} × ${height}.`);
} finally {
    page.close();
    page.closeAllConnections();
    await safari?.close();
}
