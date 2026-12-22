import { Plugin } from "@opencode/plugin";
import { DeviceLab } from "./rpc.js";
import { selectSimulator, shutdownSimulator, simulatorInventory } from "./simulator.js";
import {
    cancelSimulatorInstall,
    simulatorInstall,
    startSimulatorInstall,
    stopSimulatorInstalls,
    waitForSimulatorInstall,
} from "./jobs.js";
import { startCompanion, stopAllCompanions, stopCompanion } from "./companion.js";
import {
    browserInstall,
    browserStatus,
    cancelBrowserInstall,
    startBrowserInstall,
    stopBrowserInstalls,
} from "./browser.js";

const empty = { type: "object", additionalProperties: false };
const downloadAction = "device_lab.install_ios.download";
const browserDownloadAction = "device_lab.install_browser.download";
const result = value => ({ content: JSON.stringify(value, null, 2) });

export function createDeviceLabPlugin({
    inventory = simulatorInventory,
    select = selectSimulator,
    startInstall = startSimulatorInstall,
    waitInstall = waitForSimulatorInstall,
    getInstall = simulatorInstall,
    cancelInstall = cancelSimulatorInstall,
    stopInstalls = stopSimulatorInstalls,
    checkBrowser = browserStatus,
    startBrowser = startBrowserInstall,
    getBrowserJob = browserInstall,
    cancelBrowser = cancelBrowserInstall,
    stopBrowsers = stopBrowserInstalls,
    start = startCompanion,
    stop = stopCompanion,
    stopAll = stopAllCompanions,
    shutdown = shutdownSimulator,
    idleShutdownMs = Number(process.env.DEVICE_LAB_SIMULATOR_IDLE_SHUTDOWN ?? 300) * 1000,
} = {}) {
    return Plugin.define({
        id: "device-lab",
        async setup(ctx) {
            let idleShutdown;
            let openCompanions = 0;
            let warm = false;
            const cancelIdleShutdown = () => {
                if (idleShutdown) clearTimeout(idleShutdown);
                idleShutdown = undefined;
            };
            const shutdownIdle = async () => {
                const wasWarm = warm || !!idleShutdown;
                cancelIdleShutdown();
                warm = false;
                if (wasWarm) await shutdown().catch(() => {});
            };
            // Reopening a warm Simulator skips Safari's cold start, so the
            // device outlives its panel until the last companion is gone.
            const scheduleIdleShutdown = () => {
                cancelIdleShutdown();
                if (!(idleShutdownMs > 0)) return;
                idleShutdown = setTimeout(() => { shutdownIdle(); }, idleShutdownMs);
                idleShutdown.unref?.();
            };
            const permissionHook = await ctx.permission.hook("evaluate", evaluation => {
                if ((evaluation.action === downloadAction || evaluation.action === browserDownloadAction)
                    && evaluation.effect !== "deny")
                    evaluation.effect = "ask";
            });
            async function installAndWait(input, context) {
                if (input.download === true) {
                    await ctx.permission.assert({
                        sessionID: context.sessionID,
                        agent: context.agent,
                        action: downloadAction,
                        resources: [input.deviceType],
                        metadata: { deviceType: input.deviceType },
                        source: { type: "tool", messageID: context.messageID, id: context.id },
                    });
                }
                const job = startInstall(input);
                return waitInstall(job.id, { signal: context.signal });
            }
            async function jobResult(context, operation) {
                try {
                    return await operation();
                } catch (error) {
                    if (error.deviceLabCode === "job-not-found")
                        return context.error("job-not-found", error.message, {});
                    throw error;
                }
            }
            const rpc = await ctx.rpc.register(DeviceLab, {
                browserStatus: async () => checkBrowser(),
                installBrowser: async input => startBrowser(input),
                agentInstallBrowser: async input => {
                    await ctx.permission.assert({
                        sessionID: input.sessionId,
                        ...(input.agent ? { agent: input.agent } : {}),
                        action: browserDownloadAction,
                        resources: ["chromium"],
                        metadata: { download: true },
                    });
                    return startBrowser({ download: true });
                },
                browserInstall: async (input, context) => jobResult(context, () => getBrowserJob(input.id)),
                cancelBrowserInstall: async (input, context) => jobResult(context, () => cancelBrowser(input.id)),
                simulators: async (input, context) => inventory({ signal: context.signal }),
                installSimulator: async input => startInstall(input),
                agentInstallSimulator: async input => {
                    if (input.download === true) {
                        await ctx.permission.assert({
                            sessionID: input.sessionId,
                            ...(input.agent ? { agent: input.agent } : {}),
                            action: downloadAction,
                            resources: [input.deviceType],
                            metadata: { deviceType: input.deviceType },
                        });
                    }
                    return startInstall({ deviceType: input.deviceType, download: input.download ?? false });
                },
                simulatorInstall: async (input, context) => jobResult(context, () => getInstall(input.id)),
                cancelSimulatorInstall: async (input, context) => jobResult(context, () => cancelInstall(input.id)),
                selectSimulator: async (input, context) => select({ ...input, signal: context.signal }),
                companionStart: async (input, context) => {
                    openCompanions++;
                    warm = true;
                    cancelIdleShutdown();
                    return start(input.sessionId, { signal: context.signal });
                },
                companionStop: async input => {
                    await stop(input.sessionId);
                    openCompanions = Math.max(0, openCompanions - 1);
                    if (!openCompanions) scheduleIdleShutdown();
                    return {};
                },
            });
            const tools = await ctx.tool.transform(editor => {
                editor.namespace({ name: "device_lab", description: "Apple Simulator inventory and setup" });
                editor.add({
                    name: "simulators",
                    description: "List iOS Simulator models, installed devices, and the configured Device Lab UDID",
                    input: empty,
                    options: { namespace: "device_lab", codemode: true },
                    execute: async (input, context) => result(await inventory({ signal: context.signal })),
                });
                editor.add({
                    name: "install_ios",
                    description: "Create and select a Device Lab Simulator for an Apple deviceType identifier. Set download=true only after the user explicitly approves Apple's large iOS runtime download; otherwise missing runtimes return setup guidance.",
                    input: {
                        type: "object",
                        properties: {
                            deviceType: { type: "string", minLength: 1, maxLength: 256 },
                            download: { type: "boolean" },
                        },
                        required: ["deviceType"],
                        additionalProperties: false,
                    },
                    options: { namespace: "device_lab", codemode: true },
                    execute: async (input, context) => result(await installAndWait(input, context)),
                });
                editor.add({
                    name: "select_ios",
                    description: "Select any available installed Apple Simulator by UDID as the Device Lab default",
                    input: {
                        type: "object",
                        properties: { udid: { type: "string", minLength: 36, maxLength: 36 } },
                        required: ["udid"],
                        additionalProperties: false,
                    },
                    options: { namespace: "device_lab", codemode: true },
                    execute: async (input, context) => result(await select({ ...input, signal: context.signal })),
                });
            });
            return async () => {
                await tools.dispose();
                await rpc.dispose();
                await permissionHook.dispose();
                await stopBrowsers();
                await stopInstalls();
                await stopAll();
                await shutdownIdle();
            };
        },
    });
}

export default createDeviceLabPlugin();
