import { execFile } from "node:child_process";
import { helper } from "./native.js";

// Touches go through the compiled host-HID helper: one process per gesture,
// because the client holds no state between them.

function run(executable, args, { developer, signal, timeout = 30000 }) {
    return new Promise((resolve, reject) => {
        execFile(executable, args, {
            timeout,
            signal,
            env: developer ? { ...process.env, DEVICE_LAB_DEVELOPER_DIR: developer } : process.env,
        }, (error, stdout, stderr) => {
            if (!error) return resolve(String(stdout).trim());
            if (signal?.aborted)
                return reject(signal.reason instanceof Error ? signal.reason : Error("Device Lab is shutting down."));
            const detail = String(stderr).trim().split("\n")[0] || error.message;
            reject(Error(`Simulator input failed: ${detail}`));
        });
    });
}

export async function inputHelper() {
    return helper("input");
}

export async function sendTap({ udid, x, y, width, height, developer, signal }) {
    const executable = await inputHelper();
    return run(executable, [udid, "tap", String(x), String(y), String(width), String(height)], { developer, signal });
}

export async function sendText({ udid, text, developer, signal }) {
    const executable = await inputHelper();
    // Each character costs a down, an up and a pause, so long text needs room.
    return run(executable, [udid, "text", text], { developer, signal, timeout: 15000 + text.length * 600 });
}

export async function sendKey({ udid, key, developer, signal }) {
    const executable = await inputHelper();
    return run(executable, [udid, "key", key], { developer, signal });
}

export async function sendButton({ udid, page, usage, edge, developer, signal }) {
    const executable = await inputHelper();
    const args = [udid, "button", String(page), String(usage)];
    if (edge) args.push(edge);
    return run(executable, args, { developer, signal });
}

export async function sendDrag({ udid, from, to, width, height, steps, ms, developer, signal }) {
    const executable = await inputHelper();
    const args = [udid, "drag", String(from.x), String(from.y), String(to.x), String(to.y), String(width), String(height)];
    if (steps !== undefined) args.push(String(steps));
    if (ms !== undefined) args.push(String(ms));
    return run(executable, args, { developer, signal });
}
