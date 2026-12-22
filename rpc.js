import { Rpc } from "@opencode/plugin/rpc";

const empty = { type: "object", additionalProperties: false };
const output = { type: "object" };
const jobInput = {
    type: "object",
    properties: { id: { type: "string", minLength: 1, maxLength: 64 } },
    required: ["id"],
    additionalProperties: false,
};
const jobMethod = () => ({
    input: jobInput,
    output,
    errors: { "job-not-found": { type: "object" } },
});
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
const agentField = { type: "string", minLength: 1, maxLength: 128 };
const agentBrowserInput = {
    type: "object",
    properties: {
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
        agent: agentField,
        download: { type: "boolean", const: true },
    },
    required: ["sessionId", "download"],
    additionalProperties: false,
};
const agentSimulatorInput = {
    type: "object",
    properties: {
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
        agent: agentField,
        deviceType: { type: "string", minLength: 1, maxLength: 256 },
        download: { type: "boolean" },
    },
    required: ["sessionId", "deviceType"],
    additionalProperties: false,
};

export const DeviceLab = Rpc.define({
    id: "device-lab",
    methods: {
        browserStatus: { input: empty, output },
        installBrowser: { input: downloadInput, output },
        agentInstallBrowser: { input: agentBrowserInput, output },
        browserInstall: jobMethod(),
        cancelBrowserInstall: jobMethod(),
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
        agentInstallSimulator: { input: agentSimulatorInput, output },
        simulatorInstall: jobMethod(),
        cancelSimulatorInstall: jobMethod(),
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
