import { Plugin } from "@opencode/plugin";
import { DeviceLab } from "./rpc.js";
import { selectSimulator, simulatorInventory } from "./simulator.js";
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
} = {}) {
    async function installAndWait(input, context) {
        const job = startInstall(input);
        return waitInstall(job.id, { signal: context.signal });
    }

    return Plugin.define({
        id: "device-lab",
        async setup(ctx) {
            const rpc = await ctx.rpc.register(DeviceLab, {
                browserStatus: async () => checkBrowser(),
                installBrowser: async input => startBrowser(input),
                browserInstall: async input => getBrowserJob(input.id),
                cancelBrowserInstall: async input => cancelBrowser(input.id),
                simulators: async (input, context) => inventory({ signal: context.signal }),
                installSimulator: async input => startInstall(input),
                simulatorInstall: async input => getInstall(input.id),
                cancelSimulatorInstall: async input => cancelInstall(input.id),
                selectSimulator: async (input, context) => select({ ...input, signal: context.signal }),
                companionStart: async (input, context) => start(input.sessionId, { signal: context.signal }),
                companionStop: async input => {
                    await stop(input.sessionId);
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
                await stopBrowsers();
                await stopInstalls();
                await stopAll();
            };
        },
    });
}

export default createDeviceLabPlugin();
