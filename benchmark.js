import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const fields = ["ttfb", "fcp", "lcp", "cls", "load", "overflow"];
const runs = 3;
const observation = 1000;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function digest(config) {
    const target = new URL(config.url);
    if (!["http:", "https:"].includes(target.protocol) || target.username || target.password)
        throw Error("Use an HTTP or HTTPS address without credentials.");
    const normalized = {
        url: target.href,
        device: String(config.device),
        cpu: Number(config.cpu),
        network: String(config.network),
        landscape: Boolean(config.landscape),
    };
    return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

function median(values) {
    const sorted = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b);
    if (!sorted.length) return null;
    const middle = sorted.length >> 1;
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function summarize(samples) {
    return Object.fromEntries(
        fields.map(field => [field, median(samples.map(sample => sample?.[field]))]),
    );
}

async function saved(file) {
    try {
        const stored = JSON.parse(await readFile(file, "utf8"));
        // Keep a missing or non-numeric entry visible as unmeasured rather than NaN.
        return Object.fromEntries(
            fields.map(field => [field, Number.isFinite(stored?.[field]) ? stored[field] : null]),
        );
    } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
    }
}

async function measure(config, createPage) {
    const { page, context } = await createPage(config);
    try {
        await page.waitForLoadState("load");
        await pause(observation);
        return await page.evaluate(() => window.deviceLabMetrics());
    } finally {
        await context.close();
    }
}

export async function benchmark(config, createPage, directory, validate = () => {}) {
    const file = join(directory, `${digest(config)}.json`);
    const previous = await saved(file);
    const samples = [];
    for (let index = 0; index < runs; index++) {
        validate();
        samples.push(await measure(config, createPage));
    }
    const current = summarize(samples);
    await mkdir(directory, { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
        await writeFile(temporary, JSON.stringify(current), { mode: 0o600 });
        validate();
        await rename(temporary, file);
    } finally {
        await rm(temporary, { force: true });
    }
    return { current, previous };
}
