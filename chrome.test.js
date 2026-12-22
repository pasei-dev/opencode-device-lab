import assert from "node:assert/strict";
import test from "node:test";
import { chromeAsset, chromeIndex, chromeManifest, describeChrome } from "./chrome.js";

const profiles = "/profiles";
const chrome = "/chrome";

function fakeFileSystem({ types = {}, bundles = {}, manifests = {} } = {}) {
    const read = async path => {
        if (manifests[path]) return manifests[path];
        if (path.startsWith(`${profiles}/`)) {
            const parts = path.split("/");
            const type = types[parts[2].replace(/\.simdevicetype$/, "")];
            const file = parts.at(-1);
            if (!type) throw Error(`missing ${path}`);
            if (file === "Info.plist") return { CFBundleIdentifier: type.identifier };
            if (file === "profile.plist") return { chromeIdentifier: type.chrome, framebufferMask: type.mask };
            if (file === "capabilities.plist") {
                return type.radius === undefined ? {} : { capabilities: { DeviceCornerRadius: type.radius } };
            }
        }
        if (path.startsWith(`${chrome}/`)) {
            const name = path.split("/")[2].replace(/\.devicechrome$/, "");
            const bundle = bundles[name];
            if (!bundle) throw Error(`missing ${path}`);
            return { CFBundleIdentifier: bundle };
        }
        throw Error(`missing ${path}`);
    };
    const list = async path => {
        if (path === profiles) return Object.keys(types).map(name => `${name}.simdevicetype`);
        if (path === chrome) return Object.keys(bundles).map(name => `${name}.devicechrome`);
        return [];
    };
    return { read, list };
}

function fakeArtwork() {
    const naturalSize = async path => {
        const name = path.split("/").at(-1);
        if (name === "MASK-1.pdf") return { width: 1125, height: 2436 };
        if (name === "Phone TL.pdf") return { width: 97, height: 97 };
        if (name === "Mute BTN.pdf") return { width: 6, height: 30 };
        if (name === "Mute BTN Dn.pdf") return { width: 6, height: 30 };
        if (name === "X_Power BTN.pdf") return { width: 7, height: 40 };
        if (name === "Vol BTN.pdf") return { width: 6, height: 36 };
        return { width: 97, height: 97 };
    };
    const rasterize = async (path, width) => Buffer.from(`${path}@${width}`);
    return { naturalSize, rasterize };
}

const phoneManifest = {
    identifier: "com.apple.dt.devicekit.chrome.phone3",
    images: {
        sizing: { topHeight: 22, rightWidth: 22, bottomHeight: 22, leftWidth: 22 },
        devicePadding: { top: 0, right: 9, bottom: 0, left: 9 },
        top: "PhoneTop", bottom: "PhoneBase", left: "PhoneLeft", right: "PhoneRight",
        topLeft: "Phone TL", topRight: "Phone TR", bottomLeft: "Phone BL", bottomRight: "Phone BR",
    },
    inputs: [
        { name: "mute", type: "switch", accessibilityTitle: "Mute", anchor: "left", image: "Mute BTN", imageDown: "Mute BTN Dn", usagePage: 11, usage: 46, offsets: { normal: { x: 8, y: 138 } } },
        { name: "power", anchor: "right", image: "X_Power BTN", usagePage: 12, usage: 48, onTop: true, offsets: { normal: { x: -8, y: 229 } } },
    ],
};

test("chromeIndex pairs every device type with Apple's chrome bundle", async () => {
    const fs = fakeFileSystem({
        types: {
            "iPhone 13 mini": {
                identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini",
                chrome: "com.apple.dt.devicekit.chrome.phone3", mask: "MASK-1",
            },
            "Apple TV 4K": { identifier: "com.apple.CoreSimulator.SimDeviceType.Apple-TV-4K", chrome: "com.apple.dt.devicekit.chrome.tv" },
        },
        bundles: { phone3: "com.apple.dt.devicekit.chrome.phone3" },
    });
    const index = await chromeIndex({ profiles, chrome, ...fs });
    assert.deepEqual(index, [{
        deviceType: "com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini",
        chrome: "com.apple.dt.devicekit.chrome.phone3",
        mask: "MASK-1",
        bundle: "phone3",
        directory: "phone3.devicechrome",
    }]);
});

test("describeChrome returns the nine-slice frame with buttons and mask", async () => {
    const fs = fakeFileSystem({
        types: { "iPhone 13 mini": {
            identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini",
            chrome: "com.apple.dt.devicekit.chrome.phone3", mask: "MASK-1",
        } },
        bundles: { phone3: "com.apple.dt.devicekit.chrome.phone3" },
        manifests: { [`${chrome}/phone3.devicechrome/Contents/Resources/chrome.json`]: phoneManifest },
    });
    const frame = await describeChrome("com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini", { profiles, chrome, ...fs });
    assert.equal(frame.bundle, "phone3");
    assert.equal(frame.id, "com.apple.dt.devicekit.chrome.phone3");
    assert.deepEqual(frame.sizing, { top: 22, right: 22, bottom: 22, left: 22 });
    assert.deepEqual(frame.padding, { top: 0, right: 9, bottom: 0, left: 9 });
    assert.deepEqual(frame.images, {
        top: "PhoneTop.pdf", bottom: "PhoneBase.pdf", left: "PhoneLeft.pdf", right: "PhoneRight.pdf",
        topLeft: "Phone TL.pdf", topRight: "Phone TR.pdf", bottomLeft: "Phone BL.pdf", bottomRight: "Phone BR.pdf",
    });
    assert.deepEqual(frame.inputs, [
        { name: "mute", title: "Mute", type: "switch", anchor: "left", onTop: false, image: "Mute BTN.pdf", imageDown: "Mute BTN Dn.pdf", usagePage: 11, usage: 46, offsets: { x: 8, y: 138 } },
        { name: "power", title: "power", type: undefined, anchor: "right", onTop: true, image: "X_Power BTN.pdf", imageDown: undefined, usagePage: 12, usage: 48, offsets: { x: -8, y: 229 } },
    ]);
    assert.equal(frame.mask, "MASK-1.pdf");
});

test("describeChrome ignores unknown models and chrome bundles that ship no manifest", async () => {
    const fs = fakeFileSystem({
        types: { "iPhone 13 mini": {
            identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini",
            chrome: "com.apple.dt.devicekit.chrome.phone3", mask: "MASK-1",
        } },
        bundles: { phone3: "com.apple.dt.devicekit.chrome.phone3" },
    });
    assert.equal(await describeChrome("com.apple.CoreSimulator.SimDeviceType.iPad-Pro", { profiles, chrome, ...fs }), null);
    assert.equal(await describeChrome(undefined, { profiles, chrome, ...fs }), null);
    assert.equal(await describeChrome("com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini", { profiles, chrome, ...fs }), null);
});

test("chromeManifest returns artwork URLs and button geometry", async () => {
    const deviceType = "com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini";
    const fs = fakeFileSystem({
        types: { "iPhone 13 mini": {
            identifier: deviceType, radius: 44,
            chrome: "com.apple.dt.devicekit.chrome.phone3", mask: "MASK-1",
        } },
        bundles: { phone3: "com.apple.dt.devicekit.chrome.phone3" },
        manifests: { [`${chrome}/phone3.devicechrome/Contents/Resources/chrome.json`]: phoneManifest },
    });
    const manifest = await chromeManifest(deviceType, { profiles, chrome, ...fs, ...fakeArtwork() });
    assert.equal(manifest.radius, 44);
    assert.deepEqual(manifest, {
        bundle: "phone3",
        id: "com.apple.dt.devicekit.chrome.phone3",
        artwork: 97,
        bezel: 22,
        radius: 44,
        mask: "/chrome/phone3/mask.png",
        maskSize: { width: 1125, height: 2436 },
        images: {
            topLeft: "/chrome/phone3/topLeft.png",
            topRight: "/chrome/phone3/topRight.png",
            bottomLeft: "/chrome/phone3/bottomLeft.png",
            bottomRight: "/chrome/phone3/bottomRight.png",
            top: "/chrome/phone3/top.png",
            bottom: "/chrome/phone3/bottom.png",
            left: "/chrome/phone3/left.png",
            right: "/chrome/phone3/right.png",
        },
        buttons: [
            {
                name: "mute", title: "Mute", image: "/chrome/phone3/button-0.png",
                type: "switch", imageDown: "/chrome/phone3/button-0-down.png", usagePage: 11, usage: 46,
                side: "left", x: 8, y: 138, width: 6, height: 30,
            },
            {
                name: "power", title: "power", image: "/chrome/phone3/button-1.png",
                type: null, imageDown: null, usagePage: 12, usage: 48,
                side: "right", x: -8, y: 229, width: 7, height: 40,
            },
        ],
    });
});

test("chromeManifest declines artwork the corner-tile model cannot express", async () => {
    const deviceType = "com.apple.CoreSimulator.SimDeviceType.iPhone-SE-3rd-generation";
    const fs = fakeFileSystem({
        types: { "iPhone SE (3rd generation)": {
            identifier: deviceType, radius: 0,
            chrome: "com.apple.dt.devicekit.chrome.phone3", mask: "MASK-1",
        } },
        bundles: { phone3: "com.apple.dt.devicekit.chrome.phone3" },
        manifests: { [`${chrome}/phone3.devicechrome/Contents/Resources/chrome.json`]: phoneManifest },
    });
    const rectangular = {
        ...fakeArtwork(),
        naturalSize: async path => path.endsWith("Phone TL.pdf") ? { width: 97, height: 111 } : { width: 1, height: 97 },
    };
    assert.equal(await chromeManifest(deviceType, { profiles, chrome, ...fs, ...rectangular }), null,
        "a rectangular corner belongs to the drawn frame");
    const tall = {
        ...phoneManifest,
        images: { ...phoneManifest.images, sizing: { topHeight: 111, rightWidth: 28, bottomHeight: 111, leftWidth: 28 } },
    };
    const uneven = fakeFileSystem({
        types: { "iPhone SE (3rd generation)": {
            identifier: deviceType, radius: 0,
            chrome: "com.apple.dt.devicekit.chrome.phone3", mask: "MASK-1",
        } },
        bundles: { phone3: "com.apple.dt.devicekit.chrome.phone3" },
        manifests: { [`${chrome}/phone3.devicechrome/Contents/Resources/chrome.json`]: tall },
    });
    assert.equal(await chromeManifest(deviceType, { profiles, chrome, ...uneven, ...fakeArtwork() }), null,
        "different insets per side have no place in the tile model");
});

test("chromeManifest returns null for unknown models, missing bundles and missing masks", async () => {
    const deviceType = "com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini";
    const type = { identifier: deviceType, chrome: "com.apple.dt.devicekit.chrome.phone3" };
    const bundles = { phone3: "com.apple.dt.devicekit.chrome.phone3" };
    const manifests = { [`${chrome}/phone3.devicechrome/Contents/Resources/chrome.json`]: phoneManifest };
    const missingMask = fakeFileSystem({ types: { "iPhone 13 mini": type }, bundles, manifests });
    const options = { profiles, chrome, ...missingMask, ...fakeArtwork() };
    assert.equal(await chromeManifest("com.apple.CoreSimulator.SimDeviceType.Unknown", options), null);
    assert.equal(await chromeManifest(deviceType, options), null);
    const missingBundle = fakeFileSystem({ types: { "iPhone 13 mini": { ...type, mask: "MASK-1" } }, manifests });
    assert.equal(await chromeManifest(deviceType, { profiles, chrome, ...missingBundle, ...fakeArtwork() }), null);
});

test("chromeManifest resolves every image path for four inputs and a mask", async () => {
    const deviceType = "com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini";
    const fourInputs = {
        ...phoneManifest,
        inputs: [
            phoneManifest.inputs[0],
            { name: "volume-up", accessibilityTitle: "Volume Up", anchor: "left", image: "Vol BTN", offsets: { normal: { x: 8, y: 206 } } },
            { name: "volume-down", accessibilityTitle: "Volume Down", anchor: "left", image: "Vol BTN", offsets: { normal: { x: 8, y: 297 } } },
            phoneManifest.inputs[1],
        ],
    };
    const fs = fakeFileSystem({
        types: { "iPhone 13 mini": {
            identifier: deviceType, chrome: "com.apple.dt.devicekit.chrome.phone3", mask: "MASK-1",
        } },
        bundles: { phone3: "com.apple.dt.devicekit.chrome.phone3" },
        manifests: { [`${chrome}/phone3.devicechrome/Contents/Resources/chrome.json`]: fourInputs },
    });
    const options = { profiles, chrome, ...fs, ...fakeArtwork() };
    const manifest = await chromeManifest(deviceType, options);
    assert.equal(manifest.radius, 0);
    assert.equal(manifest.buttons.length, 4);
    const urls = [
        manifest.mask, ...Object.values(manifest.images),
        ...manifest.buttons.flatMap(button => [button.image, button.imageDown].filter(Boolean)),
    ];
    assert.equal(urls.length, 14);
    const assets = new Map();
    for (const url of urls) {
        const name = url.split("/").at(-1).replace(/\.png$/, "");
        const asset = await chromeAsset("phone3", name, options);
        assert.ok(asset, url);
        assert.equal(await asset.rasterize(291).then(png => png.toString()), `${asset.path}@291`);
        assets.set(name, asset);
    }
    assert.equal(assets.get("mask").path, `${profiles}/iPhone 13 mini.simdevicetype/Contents/Resources/MASK-1.pdf`);
    assert.equal(assets.get("button-0-down").path, `${chrome}/phone3.devicechrome/Contents/Resources/Mute BTN Dn.pdf`);
    assert.equal(await chromeAsset("phone3", "../profile", options), null);
});
