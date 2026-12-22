import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { imageDimensions } from "./png.js";

// A Simulator screenshot costs about 1.4 s, so a smooth pane needs the display
// surface itself. Apple exposes it through private CoreSimulator API, which
// `native/frames.m` speaks; this module compiles that helper once per source
// revision and turns its length-prefixed frames into a latest-frame feed.

const source = fileURLToPath(new URL("./native/frames.m", import.meta.url));
const xcrun = process.env.DEVICE_LAB_XCRUN || "/usr/bin/xcrun";
const maximumFrame = 8 * 1024 * 1024;

// The pane never shows the display larger than about half its pixels, and a
// smaller frame costs a quarter of the bytes to encode and send.
export const frameScale = 0.5;

let pending;

async function compile(destination) {
    const staging = `${destination}.${process.pid}.tmp`;
    await new Promise((resolve, reject) => {
        execFile(xcrun, [
            "--sdk", "macosx", "clang", "-fobjc-arc", "-O2",
            "-framework", "Foundation", "-framework", "IOSurface",
            "-framework", "CoreGraphics", "-framework", "ImageIO",
            source, "-o", staging,
        ], { timeout: 120000 }, (error, stdout, stderr) => {
            if (!error) return resolve();
            const detail = String(stderr).trim().split("\n")[0] || error.message;
            reject(Error(`The Simulator frame helper could not be built: ${detail}`));
        });
    });
    await rename(staging, destination);
    return destination;
}

export async function framesHelper() {
    if (pending) return pending;
    pending = (async () => {
        const text = await readFile(source);
        const revision = createHash("sha256").update(text).digest("hex").slice(0, 16);
        const directory = join(tmpdir(), "device-lab-native");
        const destination = join(directory, `frames-${revision}`);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        try {
            await stat(destination);
            return destination;
        } catch {}
        try {
            return await compile(destination);
        } catch (error) {
            await rm(`${destination}.${process.pid}.tmp`, { force: true }).catch(() => {});
            throw error;
        }
    })().finally(() => {
        pending = undefined;
    });
    return pending;
}

export function readFrames(onFrame) {
    let buffered = Buffer.alloc(0);
    return chunk => {
        buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
        while (buffered.length >= 4) {
            const length = buffered.readUInt32BE(0);
            if (length < 4 || length > maximumFrame) {
                buffered = Buffer.alloc(0);
                throw Error("The Simulator frame helper sent a malformed frame.");
            }
            if (buffered.length < 4 + length) return;
            const image = buffered.subarray(4, 4 + length);
            buffered = buffered.subarray(4 + length);
            onFrame(image);
        }
    };
}

export async function startFrames({
    udid,
    fps = 30,
    scale = frameScale,
    quality = 0.55,
    developer = "/Applications/Xcode.app/Contents/Developer",
    signal,
    helper,
} = {}) {
    const executable = helper ?? await framesHelper();
    const listeners = new Set();
    let child;
    let latest;
    let stopped = false;
    let restarted = 0;

    const start = () => {
        child = spawn(executable, [
            udid, "--fps", String(fps), "--scale", String(scale),
            "--quality", String(quality), "--developer", developer,
        ], { stdio: ["ignore", "pipe", "pipe"] });
        let stderr = "";
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", text => {
            stderr = (stderr + text).slice(-2000);
        });
        const parse = readFrames(image => {
            const dimensions = imageDimensions(image);
            latest = { image, ...dimensions, sequence: (latest?.sequence ?? 0) + 1, at: Date.now() };
            for (const listener of listeners) listener(latest);
        });
        child.stdout.on("data", chunk => {
            try {
                parse(chunk);
            } catch {
                child.kill("SIGKILL");
            }
        });
        child.once("exit", () => {
            if (stopped) return;
            // A helper that dies after delivering frames gets a few restarts;
            // one that dies before any frame is a host problem worth reporting.
            if (latest && restarted < 3) {
                restarted++;
                start();
            }
        });
        child.once("error", () => {});
        return { stderr: () => stderr };
    };

    const handle = start();

    const stop = () => {
        if (stopped) return;
        stopped = true;
        listeners.clear();
        child?.kill("SIGTERM");
    };
    signal?.addEventListener("abort", stop, { once: true });

    return {
        latest: () => (stopped ? undefined : latest),
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        stop,
        get error() {
            return handle.stderr().trim().split("\n").pop() || "";
        },
    };
}
