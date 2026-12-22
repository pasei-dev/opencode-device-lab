import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const fixture = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Device Lab Safari driver fixture</title>
    <style>html,body{margin:0;min-height:100%;background:#174a7c;color:white;font:32px sans-serif}main{padding:48px}</style>
    <main><h1>Device Lab real Safari driver</h1><p>Distinctive loopback fixture; no external resources.</p></main>`;

function invalid(message) {
    const error = Error(message);
    error.usage = true;
    return error;
}

function parse(argv) {
    let capture;
    for (let index = 0; index < argv.length; index++) {
        const argument = argv[index];
        if (argument !== "--capture") throw invalid(`Unknown argument ${argument}. Usage: node verify-ios-driver.js [--capture <path>]`);
        if (capture !== undefined) throw invalid("--capture may only be supplied once.");
        const value = argv[++index];
        if (!value || value.startsWith("--")) throw invalid("--capture needs a value.");
        capture = value;
    }
    return capture;
}

async function drive(url, capture) {
    try {
        const { stdout, stderr } = await exec(process.execPath, [
            join(here, "drive.js"), url, "--mode", "ios", "--capture", capture,
        ], { cwd: here, timeout: 360000, maxBuffer: 16 * 1024 * 1024 });
        return { code: 0, stdout, stderr };
    } catch (error) {
        return {
            code: typeof error.code === "number" ? error.code : 1,
            stdout: error.stdout ?? "", stderr: error.stderr ?? "", message: error.message,
        };
    }
}

function driverOutput(run) {
    const output = [run.stderr, run.stdout].filter(Boolean).join("\n").trim();
    return output || run.message || `drive.js exited with code ${run.code}.`;
}

async function closePage(page) {
    if (!page.listening) return;
    const closed = new Promise(done => page.close(done));
    page.closeAllConnections();
    await closed;
}

async function main() {
    const requested = parse(process.argv.slice(2));
    const requests = [];
    const page = createServer((request, response) => {
        requests.push({ url: request.url, userAgent: request.headers["user-agent"] });
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.setHeader("Cache-Control", "no-store");
        response.end(fixture);
    });
    let directory;
    let success;
    let failure;
    try {
        if (requested === undefined) directory = await mkdtemp(join(tmpdir(), "device-lab-ios-driver-"));
        const capture = resolve(requested ?? join(directory, "frame.png"));
        page.listen(0, "127.0.0.1");
        await once(page, "listening");
        const url = `http://127.0.0.1:${page.address().port}/`;
        const run = await drive(url, capture);
        assert.equal(run.code, 0, driverOutput(run));
        assert.equal(run.stderr, "", run.stderr || "drive.js wrote to stderr.");
        const stdout = run.stdout.trim();
        assert.ok(stdout, "drive.js stdout was empty.");
        const lines = stdout.split("\n");
        assert.equal(lines.length, 1, `drive.js stdout should hold exactly one JSON object:\n${run.stdout}`);
        let report;
        try {
            report = JSON.parse(lines[0]);
        } catch (error) {
            throw Error(`drive.js stdout was not JSON: ${error.message}\n${run.stdout}`);
        }
        assert.ok(report && typeof report === "object" && !Array.isArray(report), "drive.js stdout was not a JSON object.");
        assert.equal(report.ok, true);
        assert.equal(report.mode, "ios");
        assert.equal(report.frame?.safari, true);
        assert.equal(report.frame?.url, url);
        assert.equal(report.capture, capture);
        assert.ok(requests.some(request => request.url === "/" && /Safari/.test(request.userAgent ?? "")),
            "Safari did not request the loopback fixture.");

        const image = await readFile(capture);
        assert.ok(image.length >= 24 && image.subarray(0, 8).equals(signature), "Capture is not a PNG.");
        const width = image.readUInt32BE(16);
        const height = image.readUInt32BE(20);
        assert.ok(width > 0 && height > 0, `Invalid PNG dimensions ${width} × ${height}.`);
        assert.equal(report.width, width);
        assert.equal(report.height, height);
        const mode = (await stat(capture)).mode & 0o777;
        assert.equal(mode, 0o600, `Capture mode was ${mode.toString(8)}, expected 600.`);
        success = `Real Safari driver passed: PNG ${width} × ${height}; capture: ${capture}`;
    } catch (error) {
        failure = error;
    } finally {
        try {
            await closePage(page);
        } catch (error) {
            failure ??= error;
        }
        if (directory) {
            try {
                await rm(directory, { recursive: true, force: true });
            } catch (error) {
                failure ??= error;
            }
        }
    }
    if (failure) throw failure;
    console.log(success);
    return 0;
}

try {
    process.exitCode = await main();
} catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = error.usage ? 2 : 1;
}
