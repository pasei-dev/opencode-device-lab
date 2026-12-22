import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installSimulator, simulatorInventory } from "./simulator.js";

const usage = `Usage: node setup-ios.js [--device-type <identifier>] [--download] [--list]

Create and select a Device Lab Simulator. --download permits Apple's large iOS
runtime download when no compatible runtime is installed. --list prints models
and installed devices as JSON without changing anything.`;

export async function setup({ log = console, ...options } = {}) {
    try {
        const device = await installSimulator(options);
        log.log(`${device.created ? "Created" : "Using"} ${device.name} on ${device.runtimeName}.`);
        return true;
    } catch (error) {
        log.error(error.message);
        return false;
    }
}

async function main(argv) {
    const options = {};
    let list = false;
    for (let index = 0; index < argv.length; index++) {
        const argument = argv[index];
        if (argument === "--download") options.download = true;
        else if (argument === "--list") list = true;
        else if (argument === "--help") {
            console.log(usage);
            return;
        } else if (argument === "--device-type") {
            options.deviceType = argv[++index];
            if (!options.deviceType) throw Error("--device-type needs a value.");
        } else throw Error(`Unknown option ${argument}.\n${usage}`);
    }
    if (list) {
        console.log(JSON.stringify(await simulatorInventory(), null, 2));
        return;
    }
    if (!await setup(options)) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).catch(error => {
        console.error(`Apple Simulator setup failed: ${String(error.stderr || error.message).trim().split("\n")[0]}`);
        process.exitCode = 1;
    });
}
