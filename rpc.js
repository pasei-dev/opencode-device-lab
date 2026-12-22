import { Rpc } from "@opencode/plugin/rpc";

const empty = { type: "object", additionalProperties: false };
const output = { type: "object" };
const jobInput = {
    type: "object",
    properties: { id: { type: "string", minLength: 1, maxLength: 64 } },
    required: ["id"],
    additionalProperties: false,
};
const sessionInput = {
    type: "object",
    properties: { sessionId: { type: "string", minLength: 1, maxLength: 128 } },
    required: ["sessionId"],
    additionalProperties: false,
};
const downloadInput = {
    type: "object",
    properties: { download: { type: "boolean", const: true } },
    required: ["download"],
    additionalProperties: false,
};

export const DeviceLab = Rpc.define({
    id: "device-lab",
    methods: {
        browserStatus: { input: empty, output },
        installBrowser: { input: downloadInput, output },
        browserInstall: { input: jobInput, output },
        cancelBrowserInstall: { input: jobInput, output },
        simulators: { input: empty, output },
        installSimulator: {
            input: {
                type: "object",
                properties: {
                    deviceType: { type: "string", minLength: 1, maxLength: 256 },
                    download: { type: "boolean" },
                },
                required: ["deviceType"],
                additionalProperties: false,
            },
            output,
        },
        simulatorInstall: { input: jobInput, output },
        cancelSimulatorInstall: { input: jobInput, output },
        selectSimulator: {
            input: {
                type: "object",
                properties: { udid: { type: "string", minLength: 36, maxLength: 36 } },
                required: ["udid"],
                additionalProperties: false,
            },
            output,
        },
        companionStart: { input: sessionInput, output },
        companionStop: { input: sessionInput, output },
    },
    events: {},
});
