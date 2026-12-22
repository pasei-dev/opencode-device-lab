const send = message => process.send(message);
let releaseClose;
const closeReleased = new Promise(resolve => {
    releaseClose = resolve;
});
process.on("message", message => {
    if (message?.type === "release-close") releaseClose();
});
process.channel.unref();

let closePromise;
function closeFirstPreview() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
        const keepAlive = setInterval(() => {}, 1000);
        send({ type: "close" });
        try {
            await closeReleased;
        } finally {
            clearInterval(keepAlive);
        }
    })();
    return closePromise;
}

let openSafariCalls = 0;
function rotatedFrame() {
    const image = Buffer.alloc(24);
    image.writeUInt32BE(0x89504e47, 0);
    image.writeUInt32BE(0x0d0a1a0a, 4);
    image.writeUInt32BE(13, 8);
    image.writeUInt32BE(0x49484452, 12);
    image.writeUInt32BE(812, 16);
    image.writeUInt32BE(375, 20);
    return image;
}
export async function openSafari(url, options) {
    openSafariCalls++;
    send({ type: "openSafari", call: openSafariCalls, url, udid: options?.udid });
    if (openSafariCalls > 1) {
        return new Promise(() => {
            setInterval(() => {}, 1000);
        });
    }
    return {
        close: closeFirstPreview, frame: async () => rotatedFrame(), screenshot: async () => rotatedFrame(),
        width: 375, height: 812,
        device: {
            udid: "582059AB-1CEA-416A-957B-61D1FD521D15",
            name: "Device Lab — iPhone 13 mini",
            runtimeName: "iOS 27.3",
            deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini",
        },
    };
}

export function cancelSafari() {
    send({ type: "cancelSafari" });
}

let connected = true;
const browser = {
    on() {},
    isConnected: () => connected,
    async close() {
        connected = false;
    },
};
const profile = { screen: { width: 375, height: 812 } };
export const chromium = { launch: async () => {
    send({ type: "launch" });
    return browser;
} };
export const devices = {
    "iPhone 13 Mini": profile,
    "iPhone 16 Pro": profile,
    "Pixel 7": profile,
};
