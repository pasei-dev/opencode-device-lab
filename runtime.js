import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const packageRoot = dirname(fileURLToPath(import.meta.url));
// OpenCode may be a compiled host executable, so the companion needs an explicit Node runtime.
export const nodeBin = process.env.DEVICE_LAB_NODE_BIN || "node";
