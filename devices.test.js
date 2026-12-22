import assert from "node:assert/strict";
import test from "node:test";
import {
    describeEmulation,
    describeSimulator,
    emulationDevice,
    presetList,
} from "./devices.js";

const type = model => `com.apple.CoreSimulator.SimDeviceType.${model}`;
const landscapeSafeAreas = {
    mini: { top: 0, bottom: 21, left: 50, right: 50 },
    se: { top: 0, bottom: 0, left: 20, right: 20 },
    pro: { top: 0, bottom: 21, left: 62, right: 62 },
    pixel: { top: 0, bottom: 21, left: 24, right: 24 },
};

function assertSafeAreaFits(device) {
    assert.ok(device.safeArea.top + device.safeArea.bottom < device.height);
}

test("describeEmulation describes every preset in portrait and landscape", () => {
    assert.deepEqual(presetList.map(device => device.id), ["mini", "se", "pro", "pixel"]);
    for (const preset of presetList) {
        assert.deepEqual(describeEmulation(preset.id), {
            mode: "emulate",
            id: preset.id,
            name: preset.name,
            width: preset.width,
            height: preset.height,
            pixelRatio: preset.pixelRatio,
            coordinateSpace: "css",
            orientation: "portrait",
            notch: { ...preset.notch, side: "top" },
            safeArea: { ...preset.safeArea },
        });
        assert.deepEqual(describeEmulation(preset.id, { landscape: true }), {
            mode: "emulate",
            id: preset.id,
            name: preset.name,
            width: preset.height,
            height: preset.width,
            pixelRatio: preset.pixelRatio,
            coordinateSpace: "css",
            orientation: "landscape",
            notch: { ...preset.notch, side: "left" },
            safeArea: landscapeSafeAreas[preset.id],
        });
    }
});

test("emulationDevice returns a deep copy", () => {
    const original = structuredClone(presetList);
    const device = emulationDevice("pro");
    assert.deepEqual(device, original[2]);

    device.name = "Changed";
    device.notch.width = 0;
    device.safeArea.top = 0;

    assert.deepEqual(presetList, original);
});

test("emulationDevice rejects an unknown preset with the exact error", () => {
    assert.throws(() => emulationDevice("watch"), error => {
        assert.equal(error.message, "Unknown device preset: watch.");
        return true;
    });
});

test("describeSimulator describes an iPhone 13 mini screenshot", () => {
    const deviceType = type("iPhone-13-mini");
    const device = describeSimulator({ deviceType, name: "iPhone 13 mini", runtime: "iOS-18.0" });

    assert.deepEqual(device, {
        mode: "ios",
        name: "iPhone 13 mini",
        deviceType,
        runtime: "iOS-18.0",
        width: 1080,
        height: 2340,
        pixelRatio: 3,
        coordinateSpace: "pixels",
        orientation: "portrait",
        points: { width: 360, height: 780 },
        notch: { kind: "notch", width: 486, height: 90, radius: 45, top: 0, side: "top" },
        safeArea: { top: 150, right: 0, bottom: 102, left: 0 },
    });
    assertSafeAreaFits(device);
});

test("describeSimulator describes an iPhone 16 Pro screenshot", () => {
    const device = describeSimulator({ deviceType: type("iPhone-16-Pro"), width: 1206, height: 2622 });

    assert.equal(device.pixelRatio, 3);
    assert.deepEqual(device.points, { width: 402, height: 874 });
    assert.deepEqual(device.notch, {
        kind: "dynamic-island", width: 375, height: 108, radius: 54, top: 33, side: "top",
    });
    assert.deepEqual(device.safeArea, { top: 186, right: 0, bottom: 102, left: 0 });
    assert.equal(device.safeArea.top / device.pixelRatio, 62);
    assertSafeAreaFits(device);
});

test("describeSimulator describes an iPhone SE screenshot", () => {
    const device = describeSimulator({ deviceType: type("iPhone-SE-3rd-generation"), width: 750, height: 1334 });

    assert.equal(device.pixelRatio, 2);
    assert.deepEqual(device.points, { width: 375, height: 667 });
    assert.deepEqual(device.notch, { kind: "none", width: 0, height: 0, radius: 0, top: 0, side: "top" });
    assert.deepEqual(device.safeArea, { top: 40, right: 0, bottom: 0, left: 0 });
    assertSafeAreaFits(device);
});

test("describeSimulator describes an iPad screenshot", () => {
    const device = describeSimulator({ deviceType: type("iPad-A16") });

    assert.equal(device.pixelRatio, 2);
    assert.deepEqual(device.notch, { kind: "none", width: 0, height: 0, radius: 0, top: 0, side: "top" });
    assert.deepEqual(device.safeArea, { top: 40, right: 0, bottom: 0, left: 0 });
    assertSafeAreaFits(device);
});

test("describeSimulator falls back to a notched 3x device for an empty type", () => {
    const device = describeSimulator();

    assert.equal(device.pixelRatio, 3);
    assert.deepEqual(device.points, { width: 360, height: 780 });
    assert.deepEqual(device.notch, { kind: "notch", width: 486, height: 90, radius: 45, top: 0, side: "top" });
    assert.deepEqual(device.safeArea, { top: 150, right: 0, bottom: 102, left: 0 });
    assertSafeAreaFits(device);
});

test("describeSimulator recognizes other Dynamic Island models", () => {
    for (const model of ["iPhone-14-Pro", "iPhone-14-Pro-Max", "iPhone-15", "iPhone-17-Pro-Max"]) {
        const device = describeSimulator({ deviceType: type(model) });
        assert.equal(device.pixelRatio, 3);
        assert.equal(device.notch.kind, "dynamic-island");
        assert.equal(device.safeArea.top, 177);
        assertSafeAreaFits(device);
    }
});

test("describeSimulator rotates simulator safe areas and the notch side", () => {
    const device = describeSimulator({ deviceType: type("iPhone-13-mini"), width: 2340, height: 1080 });

    assert.equal(device.orientation, "landscape");
    assert.deepEqual(device.points, { width: 780, height: 360 });
    assert.equal(device.notch.side, "left");
    assert.deepEqual(device.safeArea, { top: 0, right: 150, bottom: 63, left: 150 });
    assertSafeAreaFits(device);
});

test("describeSimulator uses 2x for short or named-iPad unknown devices", () => {
    const short = describeSimulator({ width: 750, height: 1334 });
    const ipad = describeSimulator({ name: "iPad preview" });

    assert.equal(short.pixelRatio, 2);
    assert.equal(short.notch.kind, "none");
    assert.equal(ipad.pixelRatio, 2);
    assertSafeAreaFits(short);
    assertSafeAreaFits(ipad);
});

test("describeSimulator replaces invalid screenshot dimensions with the defaults", () => {
    const fallback = describeSimulator();
    for (const input of [
        { width: 0 }, { width: -1 }, { width: NaN }, { width: Infinity },
        { height: 0 }, { height: -1 }, { height: NaN }, { height: Infinity },
    ]) {
        assert.deepEqual(describeSimulator(input), fallback);
    }
});
