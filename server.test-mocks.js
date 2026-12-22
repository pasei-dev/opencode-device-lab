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
export async function openSafari(url) {
    openSafariCalls++;
    send({ type: "openSafari", call: openSafariCalls, url });
    if (openSafariCalls > 1) {
        return new Promise(() => {
            setInterval(() => {}, 1000);
        });
    }
    return { close: closeFirstPreview };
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
export const chromium = { launch: async () => browser };
export const devices = {
    "iPhone 13 Mini": profile,
    "iPhone 16 Pro": profile,
    "Pixel 7": profile,
};
