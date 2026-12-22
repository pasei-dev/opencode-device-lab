import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFrames, startFrames } from "./frames.js";

// A frame is a big-endian length followed by JPEG bytes; the helper reports the
// display size inside the JPEG header the pane and the descriptor both read.
function jpeg(width, height, fill = 0) {
    const header = Buffer.alloc(20);
    header.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08], 0);
    header.writeUInt16BE(height, 7);
    header.writeUInt16BE(width, 9);
    header.set([0xff, 0xd9], 18);
    return Buffer.concat([header, Buffer.alloc(8, fill), Buffer.alloc(8, 0xff)]);
}

function packet(image) {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(image.length);
    return Buffer.concat([size, image]);
}

test("readFrames reassembles frames split across chunks", () => {
    const frames = [];
    const parse = readFrames(image => frames.push(image));
    const first = packet(jpeg(20, 10));
    const second = packet(jpeg(40, 20));
    const stream = Buffer.concat([first, second]);
    parse(stream.subarray(0, 7));
    assert.equal(frames.length, 0);
    parse(stream.subarray(7, first.length));
    assert.equal(frames.length, 1);
    parse(stream.subarray(first.length, first.length + 10));
    assert.equal(frames.length, 1);
    parse(stream.subarray(first.length + 10));
    assert.equal(frames.length, 2);
    assert.equal(frames[1].length, jpeg(40, 20).length);
});

test("readFrames rejects a length that cannot be a frame", () => {
    const parse = readFrames(() => {});
    assert.throws(() => parse(Buffer.from([0x00, 0x00, 0x00, 0x01])), /malformed frame/);
});

test("startFrames streams the helper's frames and stops the process", async () => {
    const directory = await mkdtemp(join(tmpdir(), "device-lab-frames-"));
    const helper = join(directory, "fake-frames");
    await writeFile(helper, `#!${process.execPath}
        const frames = [
            Buffer.from([${[...jpeg(20, 10)].join(",")}]),
            Buffer.from([${[...jpeg(40, 20, 1)].join(",")}]),
        ];
        for (const image of frames) {
            const size = Buffer.alloc(4);
            size.writeUInt32BE(image.length);
            process.stdout.write(Buffer.concat([size, image]));
        }
        setInterval(() => {}, 1000);
    `);
    await chmod(helper, 0o755);
    const stream = await startFrames({ udid: "skipped", helper });
    try {
        const seen = [];
        const finished = new Promise(resolve => {
            stream.subscribe(frame => {
                seen.push(frame);
                if (seen.length === 2) resolve();
            });
        });
        await finished;
        assert.deepEqual(seen.map(frame => [frame.width, frame.height]), [[20, 10], [40, 20]]);
        assert.deepEqual(seen.map(frame => frame.sequence), [1, 2]);
        assert.equal(stream.latest().width, 40);
    } finally {
        stream.stop();
        await rm(directory, { recursive: true, force: true });
    }
});
