export const presetList = [
    { id: "mini", name: "iPhone 13 mini", width: 375, height: 812, pixelRatio: 3,
        notch: { kind: "notch", width: 162, height: 30, radius: 15, top: 0 },
        safeArea: { top: 50, bottom: 34, left: 0, right: 0 } },
    { id: "se", name: "iPhone SE", width: 375, height: 667, pixelRatio: 2,
        notch: { kind: "none", width: 0, height: 0, radius: 0, top: 0 },
        safeArea: { top: 20, bottom: 0, left: 0, right: 0 } },
    { id: "pro", name: "iPhone 16 Pro", width: 402, height: 874, pixelRatio: 3,
        notch: { kind: "dynamic-island", width: 125, height: 36, radius: 18, top: 11 },
        safeArea: { top: 62, bottom: 34, left: 0, right: 0 } },
    { id: "pixel", name: "Pixel 7", width: 412, height: 915, pixelRatio: 2.625,
        notch: { kind: "punch-hole", width: 26, height: 26, radius: 13, top: 18 },
        safeArea: { top: 24, bottom: 0, left: 0, right: 0 } },
];

export function emulationDevice(id) {
    const preset = presetList.find(item => item.id === id);
    if (!preset) throw Error(`Unknown device preset: ${id}.`);
    return structuredClone(preset);
}

export function describeEmulation(id, { landscape = false } = {}) {
    const preset = emulationDevice(id);
    return {
        mode: "emulate",
        id: preset.id,
        name: preset.name,
        width: landscape ? preset.height : preset.width,
        height: landscape ? preset.width : preset.height,
        pixelRatio: preset.pixelRatio,
        coordinateSpace: "css",
        orientation: landscape ? "landscape" : "portrait",
        notch: { ...preset.notch, side: landscape ? "left" : "top" },
        safeArea: landscape
            ? {
                top: 0,
                bottom: preset.notch.kind === "none" ? 0 : 21,
                left: preset.safeArea.top,
                right: preset.safeArea.top,
            }
            : { ...preset.safeArea },
    };
}

const simulatorNotches = {
    notch: { width: 162, height: 30, radius: 15, top: 0 },
    "dynamic-island": { width: 125, height: 36, radius: 18, top: 11 },
    "punch-hole": { width: 26, height: 26, radius: 13, top: 18 },
    none: { width: 0, height: 0, radius: 0, top: 0 },
};

function simulatorNotch(kind, pixelRatio, side) {
    const geometry = simulatorNotches[kind];
    return {
        kind,
        width: Math.round(geometry.width * pixelRatio),
        height: Math.round(geometry.height * pixelRatio),
        radius: Math.round(geometry.radius * pixelRatio),
        top: Math.round(geometry.top * pixelRatio),
        side,
    };
}

export function describeSimulator({ deviceType = "", name = "", runtime = "", width = 1080, height = 2340 } = {}) {
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
        width = 1080;
        height = 2340;
    }

    let pixelRatio;
    let kind;
    if (deviceType.includes("iPad")) {
        pixelRatio = 2;
        kind = "none";
    } else if (deviceType.includes("iPhone")) {
        const model = deviceType.match(/iPhone-(\d{1,2})(?:-|$)/);
        if (deviceType.includes("-SE-")) {
            pixelRatio = 2;
            kind = "none";
        } else if ((model && Number(model[1]) >= 15) || deviceType.includes("iPhone-14-Pro")) {
            pixelRatio = 3;
            kind = "dynamic-island";
        } else {
            pixelRatio = 3;
            kind = "notch";
        }
    } else {
        pixelRatio = height <= 1400 || name.includes("iPad") ? 2 : 3;
        const pointWidth = Math.round(width / pixelRatio);
        const pointHeight = Math.round(height / pixelRatio);
        const aspect = Math.max(pointWidth, pointHeight) / Math.min(pointWidth, pointHeight);
        kind = aspect > 1.8 && Math.min(pointWidth, pointHeight) <= 440 ? "notch" : "none";
    }

    const landscape = width > height;
    const points = {
        width: Math.round(width / pixelRatio),
        height: Math.round(height / pixelRatio),
    };
    // iPhone 16 Pro reports 62 pt; earlier Dynamic Island models report 59 pt.
    const portraitTop = kind === "dynamic-island"
        ? deviceType.includes("iPhone-16") ? 62 : 59
        : { notch: 50, none: 20, "punch-hole": 24 }[kind];
    const portraitBottom = kind === "dynamic-island" || kind === "notch" ? 34 : 0;
    const landscapeBottom = kind === "dynamic-island" || kind === "notch" ? 21 : 0;
    const scale = value => Math.round(value * pixelRatio);

    return {
        mode: "ios",
        name,
        deviceType,
        runtime,
        width,
        height,
        pixelRatio,
        coordinateSpace: "pixels",
        orientation: landscape ? "landscape" : "portrait",
        points,
        notch: simulatorNotch(kind, pixelRatio, landscape ? "left" : "top"),
        safeArea: landscape
            ? { top: 0, right: scale(portraitTop), bottom: scale(landscapeBottom), left: scale(portraitTop) }
            : { top: scale(portraitTop), right: 0, bottom: scale(portraitBottom), left: 0 },
    };
}
