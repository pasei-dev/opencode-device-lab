import { randomUUID } from "node:crypto";
import { installSimulator } from "./simulator.js";

const retention = 10 * 60 * 1000;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

export function createJobStore(resultKey, install, label) {
    const jobs = new Map();
    const missing = () => Object.assign(Error(`${label} job not found.`), { deviceLabCode: "job-not-found" });

    function view(job) {
        return {
            id: job.id,
            state: job.state,
            ...(job.progress ? { progress: { ...job.progress } } : {}),
            ...(job.result ? { [resultKey]: job.result } : {}),
            ...(job.error ? { error: job.error } : {}),
        };
    }

    function get(id) {
        const job = jobs.get(id);
        if (!job) throw missing();
        return view(job);
    }

    function cancel(id) {
        const job = jobs.get(id);
        if (!job) throw missing();
        if (job.state === "running") job.controller.abort(Error(`${label} cancelled.`));
        return view(job);
    }

    function start(options = {}) {
        const { install: injected, ...input } = options;
        const operation = injected || install;
        const id = randomUUID();
        const controller = new AbortController();
        const job = {
            id, state: "running", controller, result: null, error: "", timer: null,
            progress: { phase: "starting" },
        };
        jobs.set(id, job);
        const settled = () => {
            job.timer = setTimeout(() => jobs.delete(id), retention);
            job.timer.unref();
        };
        const progress = update => {
            job.progress = { ...job.progress, ...update };
        };
        let pending;
        try {
            pending = operation({ ...input, signal: controller.signal, progress });
        } catch (error) {
            pending = Promise.reject(error);
        }
        job.promise = Promise.resolve(pending).then(result => {
            job.result = result;
            job.state = "ready";
            job.progress = { phase: "ready", percent: 100 };
            settled();
        }, error => {
            job.error = error?.message || String(error);
            job.state = "error";
            progress({ phase: "error", detail: job.error });
            settled();
        });
        return view(job);
    }

    function stop() {
        const pending = [];
        for (const job of jobs.values()) {
            if (job.state !== "running") continue;
            job.controller.abort(Error("Device Lab is shutting down."));
            pending.push(job.promise);
        }
        return Promise.all(pending).then(() => {});
    }

    async function wait(id, { signal, interval = 250 } = {}) {
        try {
            for (;;) {
                const job = get(id);
                if (job.state === "ready") return job[resultKey];
                if (job.state === "error") throw Error(job.error);
                if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : Error(`${label} cancelled.`);
                await pause(interval);
            }
        } catch (error) {
            if (signal?.aborted) {
                try {
                    if (get(id).state === "running") cancel(id);
                } catch {}
            }
            throw error;
        }
    }

    return { start, get, cancel, stop, wait };
}

const simulatorJobs = createJobStore("device", installSimulator, "Simulator installation");

export function startSimulatorInstall(options = {}) {
    return simulatorJobs.start(options);
}

export function simulatorInstall(id) {
    return simulatorJobs.get(id);
}

export function cancelSimulatorInstall(id) {
    return simulatorJobs.cancel(id);
}

export function stopSimulatorInstalls() {
    return simulatorJobs.stop();
}

export function waitForSimulatorInstall(id, options) {
    return simulatorJobs.wait(id, options);
}
