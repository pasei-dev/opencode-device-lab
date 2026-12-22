import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// DeviceHub draws every Simulator inside Apple's own device chrome: a
// nine-slice bundle per hardware generation with exact slice insets, button
// images and a screen mask. Reading it locally keeps the pane's frame honest
// for every model instead of approximating one generic body.
export const chromeRoot = "/Library/Developer/DeviceKit/Chrome";
export const profilesRoot = "/Library/Developer/CoreSimulator/Profiles/DeviceTypes";

const slices = ["top", "bottom", "left", "right", "topLeft", "topRight", "bottomLeft", "bottomRight"];

function plist(path) {
    return new Promise((resolve, reject) => {
        execFile("/usr/bin/plutil", ["-convert", "json", "-o", "-", path], { encoding: "utf8" }, (error, stdout) => {
            if (error) return reject(error);
            try {
                resolve(JSON.parse(stdout));
            } catch (parseError) {
                reject(parseError);
            }
        });
    });
}

function command(path, args) {
    return new Promise((resolve, reject) => {
        execFile(path, args, { encoding: "utf8" }, (error, stdout) => {
            if (error) return reject(error);
            resolve(stdout);
        });
    });
}

async function rasterizePDF(path, width) {
    const directory = await mkdtemp(join(tmpdir(), "device-lab-chrome-"));
    const output = join(directory, "chrome.png");
    try {
        await command("/usr/bin/sips", [
            "-s", "format", "png", "--resampleWidth", String(width), path, "--out", output,
        ]);
        return await readFile(output);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

async function naturalSizePDF(path) {
    const output = await command("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", path]);
    const width = /pixelWidth:\s*(\d+)/.exec(output);
    const height = /pixelHeight:\s*(\d+)/.exec(output);
    if (!width || !height) throw Error(`Could not read artwork dimensions for ${path}.`);
    return { width: Number(width[1]), height: Number(height[1]) };
}

async function directoryNames(path, suffix, list) {
    const entries = await list(path).catch(() => []);
    return entries.filter(name => name.endsWith(suffix)).sort();
}

async function resolved(names, build) {
    const values = await Promise.all(names.map(name => build(name).catch(() => undefined)));
    return values.filter(Boolean);
}

async function index({ profiles = profilesRoot, chrome = chromeRoot, read = plist, list = readdir } = {}) {
    const types = await resolved(await directoryNames(profiles, ".simdevicetype", list), async name => {
        const root = join(profiles, name, "Contents");
        const profileResources = join(root, "Resources");
        let identifier;
        let profile;
        try {
            identifier = (await read(join(root, "Info.plist")))?.CFBundleIdentifier;
            profile = await read(join(profileResources, "profile.plist"));
        } catch {
            return undefined;
        }
        if (!identifier || !profile?.chromeIdentifier) return undefined;
        return {
            deviceType: identifier, chrome: profile.chromeIdentifier,
            mask: profile.framebufferMask ?? "", profileResources,
        };
    });
    const bundles = await resolved(await directoryNames(chrome, ".devicechrome", list), async name => {
        const info = await read(join(chrome, name, "Contents", "Info.plist")).catch(() => undefined);
        return info?.CFBundleIdentifier
            ? { identifier: info.CFBundleIdentifier, name: name.replace(/\.devicechrome$/, ""), directory: name }
            : undefined;
    });
    const byIdentifier = new Map(bundles.map(bundle => [bundle.identifier, bundle]));
    return types
        .filter(type => byIdentifier.has(type.chrome))
        .map(type => {
            const bundle = byIdentifier.get(type.chrome);
            return { ...type, bundle: bundle.name, directory: bundle.directory };
        });
}

export async function chromeIndex({ profiles = profilesRoot, chrome = chromeRoot, read = plist, list = readdir } = {}) {
    const types = await index({ profiles, chrome, read, list });
    return types.map(({ profileResources, ...type }) => type);
}

async function resolveMatch(match, { chrome = chromeRoot, read = plist } = {}) {
    const root = join(chrome, match.directory, "Contents", "Resources");
    const manifest = await read(join(root, "chrome.json")).catch(() => null);
    if (!manifest?.identifier || !manifest.images) return null;
    const screen = manifest.images?.sizing ?? {};
    const padding = manifest.images?.devicePadding ?? {};
    const images = {};
    for (const slice of slices) {
        const name = manifest.images?.[slice];
        if (name) images[slice] = `${name}.pdf`;
    }
    return {
        deviceType: match.deviceType,
        bundle: match.bundle,
        directory: match.directory,
        id: manifest.identifier ?? match.chrome,
        root,
        sizing: {
            top: screen.topHeight ?? 0,
            right: screen.rightWidth ?? 0,
            bottom: screen.bottomHeight ?? 0,
            left: screen.leftWidth ?? 0,
        },
        padding: {
            top: padding.top ?? 0,
            right: padding.right ?? 0,
            bottom: padding.bottom ?? 0,
            left: padding.left ?? 0,
        },
        images,
        inputs: (manifest.inputs ?? []).map(input => ({
            name: input.name,
            title: input.accessibilityTitle ?? input.name,
            type: input.type ?? undefined,
            anchor: input.anchor,
            onTop: !!input.onTop,
            image: input.image ? `${input.image}.pdf` : undefined,
            imageDown: input.imageDown ? `${input.imageDown}.pdf` : undefined,
            usagePage: input.usagePage,
            usage: input.usage,
            offsets: input.offsets?.normal ? { x: input.offsets.normal.x, y: input.offsets.normal.y } : undefined,
        })),
        mask: match.mask ? `${match.mask}.pdf` : undefined,
        profileResources: match.profileResources,
    };
}

async function resolveChrome(deviceType, options = {}) {
    const types = await index(options);
    const match = types.find(type => type.deviceType.toLowerCase() === String(deviceType ?? "").toLowerCase());
    return match ? resolveMatch(match, options) : null;
}

export async function describeChrome(deviceType, { profiles = profilesRoot, chrome = chromeRoot, read = plist, list = readdir } = {}) {
    const frame = await resolveChrome(deviceType, { profiles, chrome, read, list });
    if (!frame) return null;
    const { profileResources, ...description } = frame;
    return description;
}

function assetPaths(frame) {
    if (!frame.mask || slices.some(slice => !frame.images[slice])) return null;
    const paths = new Map([["mask", join(frame.profileResources, frame.mask)]]);
    for (const slice of slices) paths.set(slice, join(frame.root, frame.images[slice]));
    frame.inputs.forEach((input, index) => {
        if (input.image && input.offsets) paths.set(`button-${index}`, join(frame.root, input.image));
        if (input.imageDown) paths.set(`button-${index}-down`, join(frame.root, input.imageDown));
    });
    return paths;
}

async function buildManifest(frame, { read = plist, rasterize = rasterizePDF, naturalSize = naturalSizePDF } = {}) {
    const paths = assetPaths(frame);
    if (!paths) return null;
    let maskSize;
    try {
        maskSize = await naturalSize(paths.get("mask"));
    } catch {
        return null;
    }
    const capabilities = await read(join(frame.profileResources, "capabilities.plist")).catch(() => ({}));
    const artwork = await naturalSize(paths.get("topLeft"));
    // The pane draws one square corner tile per corner, which only matches the
    // artwork when the corner is square; the home-button and set-top bodies use
    // rectangular corners and keep the drawn frame instead.
    if (artwork.width !== artwork.height) return null;
    // A single bezel width per side is what the tile model can express.
    const insets = [frame.sizing.top, frame.sizing.right, frame.sizing.bottom, frame.sizing.left];
    if (new Set(insets).size !== 1) return null;
    const base = `/chrome/${frame.bundle}`;
    const images = {
        topLeft: `${base}/topLeft.png`, topRight: `${base}/topRight.png`,
        bottomLeft: `${base}/bottomLeft.png`, bottomRight: `${base}/bottomRight.png`,
        top: `${base}/top.png`, bottom: `${base}/bottom.png`,
        left: `${base}/left.png`, right: `${base}/right.png`,
    };
    const buttons = (await Promise.all(frame.inputs.map(async (input, index) => {
        const path = paths.get(`button-${index}`);
        if (!path) return null;
        const { width, height } = await naturalSize(path);
        return {
            name: input.name, title: input.title, image: `${base}/button-${index}.png`,
            type: input.type ?? null,
            imageDown: paths.has(`button-${index}-down`) ? `${base}/button-${index}-down.png` : null,
            usagePage: input.usagePage == null ? null : Number(input.usagePage),
            usage: input.usage == null ? null : Number(input.usage),
            side: input.anchor, x: input.offsets.x, y: input.offsets.y, width, height,
        };
    }))).filter(Boolean);
    const radius = capabilities?.capabilities?.DeviceCornerRadius ?? capabilities?.DeviceCornerRadius ?? 0;
    return {
        manifest: {
            bundle: frame.bundle,
            id: frame.id,
            artwork: artwork.width,
            bezel: frame.sizing.top,
            radius,
            mask: `${base}/mask.png`,
            maskSize: { width: maskSize.width, height: maskSize.height },
            images,
            buttons,
        },
        assets: paths,
        rasterize,
    };
}

export async function chromeManifest(deviceType, {
    profiles = profilesRoot, chrome = chromeRoot, read = plist, list = readdir,
    rasterize = rasterizePDF, naturalSize = naturalSizePDF,
} = {}) {
    const options = { profiles, chrome, read, list, rasterize, naturalSize };
    const frame = await resolveChrome(deviceType, options);
    if (!frame) return null;
    return (await buildManifest(frame, options))?.manifest ?? null;
}

export async function chromeAsset(bundle, name, {
    profiles = profilesRoot, chrome = chromeRoot, read = plist, list = readdir,
    rasterize = rasterizePDF, naturalSize = naturalSizePDF,
} = {}) {
    const options = { profiles, chrome, read, list, rasterize, naturalSize };
    const types = await index(options);
    for (const match of types) {
        if (match.bundle !== bundle) continue;
        const frame = await resolveMatch(match, options);
        if (!frame || !assetPaths(frame)?.has(name)) continue;
        const built = await buildManifest(frame, options);
        const path = built?.assets.get(name);
        if (!path) continue;
        return {
            path,
            manifest: built.manifest,
            rasterize: width => built.rasterize(path, width),
        };
    }
    return null;
}
