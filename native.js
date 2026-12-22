import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Two helpers talk to private Simulator API (the display surface and host
// HID), because no supported API gives a smooth frame or a touch. Neither can
// ship compiled, so each is built once per source revision into a scratch
// cache and reused until the source changes.

const xcrun = process.env.DEVICE_LAB_XCRUN || "/usr/bin/xcrun";
const helpers = new Map();

const frameworks = {
    frames: ["Foundation", "IOSurface", "CoreGraphics", "ImageIO"],
    input: ["Foundation", "AppKit"],
};

async function compile(source, destination, names) {
    const staging = `${destination}.${process.pid}.tmp`;
    const args = ["--sdk", "macosx", "clang", "-fobjc-arc", "-O2"];
    for (const name of names) args.push("-framework", name);
    args.push(source, "-o", staging);
    await new Promise((resolve, reject) => {
        execFile(xcrun, args, { timeout: 120000 }, (error, stdout, stderr) => {
            if (!error) return resolve();
            const detail = String(stderr).trim().split("\n")[0] || error.message;
            reject(Error(`The Simulator ${source} helper could not be built: ${detail}`));
        });
    });
    await rename(staging, destination);
    return destination;
}

export function helper(name) {
    if (helpers.has(name)) return helpers.get(name);
    const pending = (async () => {
        const source = fileURLToPath(new URL(`./native/${name}.m`, import.meta.url));
        const text = await readFile(source);
        const revision = createHash("sha256").update(text).digest("hex").slice(0, 16);
        const directory = join(tmpdir(), "device-lab-native");
        const destination = join(directory, `device-lab-${name}-${revision}`);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        try {
            await stat(destination);
            return destination;
        } catch {}
        try {
            return await compile(source, destination, frameworks[name]);
        } catch (error) {
            await rm(`${destination}.${process.pid}.tmp`, { force: true }).catch(() => {});
            throw error;
        }
    })().finally(() => {
        helpers.delete(name);
    });
    helpers.set(name, pending);
    return pending;
}
