const $ = selector => document.querySelector(selector);
const panel = crypto.randomUUID();
const devices = { mini: [375, 812], se: [375, 667], pro: [402, 874], pixel: [412, 915] };
const form = $("form");
const output = $("output");
const phone = $("#phone");
const screen = $("#screen");
const frame = $("#frame");
const shell = $("#shell");
const standalone = location.hash !== "#rune" && !window.opencode?.postMessage;
let config = { mode: "emulate", device: "mini", landscape: false, bare: false, cpu: 1, network: "native", url: "" };
let id;
let busy = false;
let lastReport;
let scroll = 0;
let scrolling = false;
let actualSize;
let device;
let chrome;
let iosImages = false;
let chromeDevice;
let chromePromise;
let refreshTimer;
let refreshing = false;
let inventory = { configured: null, devices: [], deviceTypes: [] };
let inventoryBusy = false;
let inventoryGeneration = 0;
let setupBusy = false;
let setupCancelling = false;
let setupJob;
let setupGeneration = 0;
let selectingSimulator = false;
let browserInstalled = null;
let browserStatusBusy = false;
let browserStatusPromise;
let browserSetupBusy = false;
let browserSetupCancelling = false;
let browserSetupJob;
let browserSetupGeneration = 0;
let browserRunPending = false;

// One embed message cannot carry a full-resolution screenshot, so a large
// image travels as indexed parts after a header that names the count.
function reportResult(requestId, result) {
    const image = typeof result?.image === "string" ? result.image : "";
    const chunk = 256 * 1024;
    if (image.length <= chunk) return report({ requestId, result });
    const { image: _image, ...rest } = result;
    const parts = Math.ceil(image.length / chunk);
    report({ requestId, result: { ...rest, imageParts: parts } });
    for (let index = 0; index < parts; index++)
        report({ requestId, imagePart: index, image: image.slice(index * chunk, (index + 1) * chunk) });
}

function report(data) {
    const text = JSON.stringify(data);
    if (text === lastReport) return;
    lastReport = text;
    if (!standalone) return window.opencode.postMessage(data);
    const m = data.metrics;
    output.textContent = data.error || (data.busy ? "Loading…" : m
        ? Object.entries(m).map(([key, value]) => `${key.toUpperCase()} ${value}`).join("    ")
        : "");
    output.hidden = !output.textContent;
}

function fit() {
    const main = $("main");
    const scale = Math.min(1, (main.clientWidth - 36) / phone.offsetWidth,
        (main.clientHeight - 36) / phone.offsetHeight);
    phone.style.setProperty("--fit", Math.max(0, scale));
}

function simulatorStatus(text, error = false) {
    const status = $("#simulator-status");
    status.textContent = text;
    status.dataset.error = String(error);
    status.hidden = !standalone || config.mode !== "ios" || !text;
}

function chromiumStatus(text, error = false) {
    const status = $("#browser-status");
    status.textContent = text;
    status.dataset.error = String(error);
    status.hidden = !standalone || config.mode !== "emulate" || !text;
}

function sync() {
    const ios = config.mode === "ios";
    const locked = busy || setupBusy || selectingSimulator || browserSetupBusy;
    for (const key of ["mode", "device", "cpu", "network"]) $("#" + key).value = String(config[key]);
    for (const control of form.elements) control.disabled = locked;
    for (const key of ["device", "cpu", "network", "rotate"]) $("#" + key).disabled = locked || ios;
    const simulatorControls = standalone && ios;
    $("#simulator").hidden = !simulatorControls || !inventory.devices.length;
    $("#create-simulator").hidden = !simulatorControls || inventory.devices.length > 0;
    $("#simulator").value = config.simulator || "";
    $("#simulator").disabled = locked || inventoryBusy;
    $("#create-simulator").disabled = locked || inventoryBusy;
    $("#cancel-simulator-install").hidden = !simulatorControls || !setupBusy;
    $("#cancel-simulator-install").disabled = busy || selectingSimulator || browserSetupBusy || setupCancelling;
    const status = $("#simulator-status");
    status.hidden = !simulatorControls || !status.textContent;
    const browserControls = standalone && !ios;
    $("#setup-browser").hidden = !browserControls || browserInstalled !== false || browserSetupBusy;
    $("#setup-browser").disabled = locked || browserStatusBusy;
    $("#cancel-browser-install").hidden = !browserControls || !browserSetupBusy;
    $("#cancel-browser-install").disabled = busy || setupBusy || selectingSimulator || browserSetupCancelling;
    const browserStatus = $("#browser-status");
    browserStatus.hidden = !browserControls || !browserStatus.textContent;
}

// Apple's DeviceHub chrome is the only exact frame for every Simulator model:
// nine-slice artwork whose corner tile spans the bezel plus the display radius,
// with buttons at their own artwork offsets. It is read from the local Xcode
// and never bundled.
function renderChrome() {
    shell.textContent = "";
    const rich = config.mode === "ios" && !!chrome && !config.bare;
    phone.dataset.chrome = String(rich);
    if (!chrome) return;
    phone.style.setProperty("--mask", `url("${chrome.mask}")`);
    // Buttons sit behind the body so only the part past its edge shows, the way
    // a phone's own buttons read from the front.
    for (const button of chrome.buttons ?? []) {
        if (!button.image) continue;
        const element = document.createElement("button");
        element.type = "button";
        element.className = "button";
        element.dataset.side = button.side;
        element.title = button.title;
        element.setAttribute("aria-label", button.title);
        element.entry = button;
        for (const [name, url] of [["art", button.image], ["art down", button.imageDown]]) {
            if (!url) continue;
            const image = document.createElement("img");
            image.src = url;
            image.className = name;
            image.alt = "";
            image.draggable = false;
            element.append(image);
        }
        element.addEventListener("click", () => {
            if (id) command("button", { name: button.name });
        });
        shell.append(element);
    }
    const base = document.createElement("i");
    base.className = "base";
    shell.append(base);
    for (const part of ["topLeft", "topRight", "bottomLeft", "bottomRight"]) {
        const url = chrome.images?.[part];
        if (!url) continue;
        const image = document.createElement("img");
        image.src = url;
        image.className = "corner";
        image.dataset.part = part;
        image.alt = "";
        shell.append(image);
    }
    for (const side of ["top", "bottom", "left", "right"]) {
        const edge = document.createElement("i");
        edge.className = `edge ${side}`;
        shell.append(edge);
    }
}

async function loadChrome(deviceType) {
    if (!deviceType || chromeDevice === deviceType) return;
    chromeDevice = deviceType;
    chrome = undefined;
    renderChrome();
    chromePromise = post({ action: "chrome", deviceType }).then(data => {
        if (chromeDevice !== deviceType) return;
        chrome = data.chrome ?? null;
        renderChrome();
        layout();
    }).catch(() => {
        if (chromeDevice === deviceType) chrome = null;
    });
    return chromePromise;
}

function layout() {
    const ios = config.mode === "ios";
    const landscape = !ios && config.landscape;
    const [w, h] = ios ? (actualSize ?? [375, 812]) : devices[config.device];
    const notch = ios ? device?.notch : undefined;
    const sideways = notch?.side === "left";
    phone.dataset.device = ios ? "ios" : config.device;
    phone.dataset.notch = ios ? (notch?.kind ?? "none") : "none";
    phone.dataset.cutoutSide = notch?.side ?? "top";
    phone.classList.toggle("landscape", landscape);
    phone.classList.toggle("bare", !!config.bare);
    phone.style.setProperty("--width", `${landscape ? h : w}px`);
    phone.style.setProperty("--height", `${landscape ? w : h}px`);
    phone.style.setProperty("--cutout-width", `${(sideways ? notch.height : notch?.width) ?? 0}px`);
    phone.style.setProperty("--cutout-height", `${(sideways ? notch.width : notch?.height) ?? 0}px`);
    phone.style.setProperty("--cutout-radius", `${notch?.radius ?? 0}px`);
    phone.style.setProperty("--cutout-top", `${notch?.top ?? 0}px`);
    const rich = ios && !!chrome && !config.bare;
    phone.dataset.chrome = String(rich);
    if (rich) {
        const points = device?.points?.width || w / 3;
        const unit = w / points;
        const artwork = chrome.artwork || 97;
        const scale = (chrome.bezel + (chrome.radius || 0)) * unit / artwork;
        phone.style.setProperty("--bezel", `${chrome.bezel * unit}px`);
        phone.style.setProperty("--tile", `${artwork * scale}px`);
        for (const element of shell.querySelectorAll(".button")) {
            const entry = element.entry;
            element.style.width = `${entry.width * scale}px`;
            element.style.height = `${entry.height * scale}px`;
            element.style.top = `${entry.y * scale}px`;
            if (entry.side === "left") element.style.left = `${-entry.x * scale}px`;
            else element.style.right = `${-Math.abs(entry.x) * scale}px`;
        }
    }
    $("#skin").textContent = config.bare ? "Show frame" : "Hide frame";
    frame.alt = ios ? "Safari in the iOS Simulator" : "Emulated device preview";
    screen.setAttribute("aria-label", ios
        ? "Safari in the iOS Simulator. Click to tap, use arrow keys to scroll."
        : "Emulated device preview. Click to tap, use arrow keys to scroll.");
    sync();
    fit();
}

function updateScreen(data) {
    if (config.mode === "ios" && data.device) {
        loadChrome(data.device.deviceType);
        device = data.device;
    }
    if (config.mode !== "ios" || !Number.isFinite(data.width) || !Number.isFinite(data.height)
        || data.width <= 0 || data.height <= 0) return;
    if (actualSize?.[0] === data.width && actualSize?.[1] === data.height) return;
    actualSize = [data.width, data.height];
    layout();
}

async function post(data) {
    const response = await fetch("/api", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
    });
    const result = await response.json();
    if (!response.ok) {
        const error = Error(result.error || "Preview unavailable");
        if (result.code) error.code = result.code;
        throw error;
    }
    return result;
}

const missingJob = error => error.code === "job-not-found";

function lock(value) {
    busy = value;
    for (const control of form.elements) control.disabled = value;
    sync();
}

function fail(error, requestId) {
    lock(false);
    id = undefined;
    frame.hidden = true;
    $("#idle").hidden = false;
    $("#hint").textContent = "Couldn’t load page";
    report({ error: error.message, busy: false });
    if (requestId !== undefined) report({ requestId, error: error.message });
}

const ms = n => n == null ? "—" : n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`;
function format(data) {
    return {
        lcp: ms(data.lcp), cls: data.cls?.toFixed(3) ?? "—", fcp: ms(data.fcp),
        ttfb: ms(data.ttfb), load: ms(data.load), overflow: `${data.overflow} px`,
    };
}
let navigating = false;
let captureRetries = 0;
let generation;
let inputQueue = Promise.resolve();
function command(action, fields = {}, requestId) {
    const run = id;
    if (!run) {
        if (requestId !== undefined) report({ requestId, error: "Open a page before running actions." });
        return;
    }
    const request = async () => {
        if (id !== run) {
            if (requestId !== undefined) report({ requestId, error: "The preview changed before the action ran." });
            return;
        }
        const history = action === "back" || action === "forward";
        if (history) navigating = true;
        try {
            const result = await post({ ...fields, action, id: run });
            if (id === run) {
                if (action === "screenshot") report({ notice: `Saved ${result.name} in Downloads` });
                if (action === "benchmark") {
                    if (generation !== result.generation) throw Error("Page changed during the benchmark.");
                    report({ generation, comparison: {
                        current: format(result.current), previous: result.previous && format(result.previous),
                    } });
                }
            }
            if (requestId !== undefined) {
                if (id === run) reportResult(requestId, result);
                else report({ requestId, error: "The preview changed during the action." });
            }
        } catch (error) {
            if (id === run) report({ commandError: error.message });
            if (requestId !== undefined) report({ requestId, error: error.message });
        } finally {
            if (history) navigating = false;
        }
    };
    if (action === "benchmark") return request();
    inputQueue = inputQueue.then(request);
}
async function refresh(run, opened) {
    if (run !== id || refreshing) return;
    refreshing = true;
    try {
        const streaming = config.mode === "ios" && !iosImages;
        const data = await post({ action: "frame", id: run, ...(streaming ? { image: false } : {}) });
        if (id !== run) return;
        captureRetries = 0;
        if (data.device) device = data.device;
        updateScreen(data);
        if (data.safari && config.mode === "ios") {
            // Live frames arrive as one multipart stream; reconnecting is only
            // needed when the preview itself changes.
            const src = `/ios-frames?id=${encodeURIComponent(run)}`;
            if (frame.dataset.stream !== run) {
                frame.dataset.stream = run;
                frame.src = src;
            }
        } else if (data.image) {
            const type = data.imageType ?? (data.safari ? "png" : "jpeg");
            const src = `data:image/${type};base64,${data.image}`;
            if (frame.src !== src) frame.src = src;
        }
        frame.hidden = false;
        $("#idle").hidden = true;
        if (busy) lock(false);
        if (data.url) {
            config.url = data.url;
            if (standalone && document.activeElement !== $("#url")) $("#url").value = data.url;
        }
        generation = data.generation;
        report({ busy: false, generation, url: data.url, back: data.back, forward: data.forward,
            device, metrics: data.safari ? undefined : format(data) });
        if (opened && opened.requestId !== undefined)
            report({ requestId: opened.requestId, result: opened.result });
        schedule(run, data.safari ? 1000 : 400);
    } catch (error) {
        const capture = /capture screenshot/i.test(error.message);
        if (capture && ++captureRetries >= 3) {
            if (run === id) fail(error, opened?.requestId);
            return;
        }
        if (navigating || capture || /context was destroyed|navigation|navigating/i.test(error.message))
            return schedule(run, 400, opened);
        if (run === id) fail(error, opened?.requestId);
    } finally {
        refreshing = false;
    }
}

function schedule(run, ms, opened) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
        if (document.hidden) return;
        refresh(run, opened);
    }, ms);
}

frame.addEventListener("error", () => {
    if (!frame.dataset.stream) return;
    // The live stream can be unavailable (an older server, a proxy); fall back
    // to one image per refresh instead of showing a broken frame.
    delete frame.dataset.stream;
    iosImages = true;
    frame.hidden = true;
    if (id) schedule(id, 0);
});

document.addEventListener("visibilitychange", () => {
    if (!document.hidden && id) schedule(id, 0);
});

function resetRun() {
    id = undefined;
    iosImages = false;
    delete frame.dataset.stream;
    captureRetries = 0;
    scroll = 0;
    frame.hidden = true;
    $("#idle").hidden = false;
}

async function loadBrowserStatus() {
    if (!standalone) return null;
    if (browserStatusPromise) return browserStatusPromise;
    browserStatusBusy = true;
    sync();
    browserStatusPromise = (async () => {
        try {
            const data = await post({ action: "browserStatus" });
            browserInstalled = data.installed;
            chromiumStatus(data.installed ? "Chromium is ready." :
                "Chromium setup is required for Device emulation. Choose Set up Chromium.");
            return browserInstalled;
        } catch (error) {
            chromiumStatus(`Couldn’t check Chromium: ${error.message}`, true);
            throw error;
        } finally {
            browserStatusBusy = false;
            browserStatusPromise = undefined;
            sync();
        }
    })();
    return browserStatusPromise;
}

async function apply(next, run, requestId) {
    if (busy && run) {
        if (requestId !== undefined) report({ requestId, error: "Wait for the current page to finish loading." });
        return;
    }
    const changedMode = next.mode && next.mode !== config.mode;
    const changedSimulator = next.simulator !== undefined && next.simulator !== config.simulator;
    if (next.mode === "ios") next = { ...next, cpu: 1, network: "native", landscape: false };
    if (changedMode || changedSimulator) {
        actualSize = undefined;
        device = undefined;
        if (!run) {
            resetRun();
            $("#hint").textContent = config.mode === "ios" ? "Choose an installed Simulator." : "";
        }
    }
    config = { ...config, ...next };
    layout();
    if (!run || !config.url.trim()) return;
    lock(true);
    resetRun();
    $("#hint").textContent = config.mode === "ios" ? "Starting Safari…" : "Loading…";
    report({ busy: true });
    let url = config.url.trim();
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
        const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?([/?#]|$)/i.test(url);
        url = (local ? "http://" : "https://") + url;
    }
    try {
        if (standalone && config.mode === "emulate") {
            if (browserInstalled === null) await loadBrowserStatus();
            if (browserInstalled === false) {
                const error = Error("Chromium setup is required for Device emulation. Choose Set up Chromium. The iOS Simulator needs no Chromium download.");
                error.code = "browser-missing";
                throw error;
            }
        }
        const result = await post({ ...config, url, panel, action: "run" });
        id = result.id;
        browserRunPending = false;
        if (result.device) device = result.device;
        updateScreen(result);
        refresh(id, { requestId, result: {
            id: result.id, width: result.width, height: result.height, mode: result.mode,
            ...(result.device ? { device: result.device } : {}),
        } });
    } catch (error) {
        const missing = standalone && config.mode === "emulate" && error.code === "browser-missing";
        if (missing) {
            browserInstalled = false;
            browserRunPending = true;
        }
        fail(error, requestId);
        if (missing) chromiumStatus(error.message, true);
    }
}

function renderInventory() {
    const installed = $("#simulator");
    installed.replaceChildren();
    if (inventory.devices.length) {
        installed.add(new Option("Choose Simulator", ""));
        for (const device of inventory.devices)
            installed.add(new Option(simulatorLabel(device), device.udid));
        installed.add(new Option("Create Simulator…", "__create"));
    }
    installed.value = config.simulator || "";
    sync();
}

function simulatorLabel(device) {
    const name = device.name.startsWith("Device Lab — ")
        ? `${device.name.slice("Device Lab — ".length)} (Device Lab)` : device.name;
    return `${name} · ${device.runtimeName}`;
}

async function loadInventory() {
    const generation = ++inventoryGeneration;
    inventoryBusy = true;
    simulatorStatus("Loading installed Simulators…");
    sync();
    try {
        const data = await post({ action: "simulators" });
        if (generation !== inventoryGeneration || config.mode !== "ios") return false;
        inventory = { configured: data.configured, devices: data.devices, deviceTypes: data.deviceTypes };
        const selected = inventory.devices.find(device => device.udid === config.simulator)
            || inventory.devices.find(device => device.udid === inventory.configured);
        config.simulator = selected?.udid;
        device = undefined;
        actualSize = undefined;
        renderInventory();
        simulatorStatus(selected ? `${selected.name} selected.` : inventory.devices.length
            ? "Choose an installed Simulator."
            : "No Simulator installed yet. Create one to use real Safari.");
        return !!selected;
    } finally {
        if (generation === inventoryGeneration) {
            inventoryBusy = false;
            sync();
        }
    }
}

function simulatorError(error) {
    const message = error.message || String(error);
    simulatorStatus(message, true);
    report({ error: message, busy: false });
    sync();
}

async function chooseSimulator(udid) {
    if (udid === "__create") return openCreateDialog();
    if (!udid) {
        config.simulator = undefined;
        actualSize = undefined;
        resetRun();
        layout();
        $("#hint").textContent = "Choose an installed Simulator.";
        simulatorStatus($("#hint").textContent);
        report({});
        return;
    }
    selectingSimulator = true;
    simulatorStatus("Selecting Simulator…");
    sync();
    try {
        const selected = await post({ action: "selectSimulator", udid });
        config.simulator = selected.udid;
        inventory.configured = selected.udid;
        if (!inventory.devices.some(item => item.udid === selected.udid)) inventory.devices.push(selected);
        actualSize = undefined;
        device = undefined;
        renderInventory();
        simulatorStatus(`${selected.name} selected.`);
        $("#hint").textContent = "";
        report({});
        if (config.url.trim()) await apply({}, true);
    } catch (error) {
        simulatorError(error);
    } finally {
        selectingSimulator = false;
        sync();
    }
}

async function finishLateSimulatorCancellation(job) {
    const generation = setupGeneration;
    const owns = () => generation === setupGeneration && setupCancelling && !setupJob;
    if (job?.id) {
        try {
            await post({ action: "cancelSimulatorInstall", id: job.id });
        } catch (error) {
            if (!owns()) return;
            if (!missingJob(error)) {
                setupBusy = true;
                setupCancelling = false;
                setupJob = job.id;
                simulatorError(error);
                return;
            }
        }
    }
    if (!owns()) return;
    setupBusy = false;
    setupCancelling = false;
    setupJob = undefined;
    simulatorStatus("Simulator setup cancelled.");
    sync();
}

function openCreateDialog() {
    if (!inventory.deviceTypes.length) return simulatorError(Error("No Simulator models are available."));
    const installed = new Set(inventory.devices
        .filter(device => device.name.startsWith("Device Lab — "))
        .map(device => device.deviceTypeIdentifier));
    const picker = $("#simulator-model");
    picker.replaceChildren();
    for (const type of inventory.deviceTypes)
        picker.add(new Option(`${type.name}${installed.has(type.identifier) ? " · already set up" : ""}`, type.identifier));
    const dialog = $("#create-simulator-dialog");
    $("#simulator").value = config.simulator || "";
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
}

async function setupSimulator(deviceType) {
    if (setupBusy) return;
    if (!deviceType) return simulatorError(Error("Choose a Simulator model."));
    const models = $("#simulator-model");
    const name = models.selectedOptions[0]?.textContent ?? "Simulator";
    const existing = inventory.devices.some(device => device.name.startsWith("Device Lab — ")
        && device.deviceTypeIdentifier === deviceType);
    const prompt = existing
        ? `Use the existing ${name.replace(" · already set up", "")} Simulator?`
        : `Create ${name}? If a compatible runtime is missing, Apple may download a large iOS runtime. This can use significant network data and disk space.`;
    if (!window.confirm(prompt)) return;
    const generation = ++setupGeneration;
    setupBusy = true;
    setupCancelling = false;
    setupJob = undefined;
    simulatorStatus("Starting Simulator setup…");
    sync();
    let device;
    let job;
    let retainJob = false;
    try {
        job = await post({ action: "installSimulator", deviceType, download: true });
        if (generation !== setupGeneration) {
            await finishLateSimulatorCancellation(job);
            return;
        }
        setupJob = job.id;
        simulatorStatus("Setting up iOS…");
        sync();
        for (;;) {
            if (generation !== setupGeneration) return;
            job = await post({ action: "simulatorInstall", id: job.id });
            if (generation !== setupGeneration) return;
            if (job.state === "ready") {
                device = job.device;
                break;
            }
            if (job.state === "error") throw Error(job.error || "Simulator setup failed.");
            await new Promise(resolve => setTimeout(resolve, 150));
        }
        if (!device?.udid) throw Error("Simulator setup returned no device.");
    } catch (error) {
        if (generation === setupGeneration && !setupCancelling && job?.state === "running" && job.id && !missingJob(error)) {
            setupCancelling = true;
            sync();
            try {
                await post({ action: "cancelSimulatorInstall", id: job.id });
            } catch (cancelError) {
                retainJob = !missingJob(cancelError);
            }
        }
        if (generation === setupGeneration) simulatorError(error);
    } finally {
        if (!job && setupCancelling && !setupJob) await finishLateSimulatorCancellation();
        else if (generation === setupGeneration) {
            setupBusy = retainJob;
            setupCancelling = false;
            setupJob = retainJob ? job.id : undefined;
            sync();
        }
    }
    if (device && generation === setupGeneration && !setupCancelling) await chooseSimulator(device.udid);
}

async function cancelSimulatorSetup() {
    if (!setupBusy || setupCancelling) return;
    const job = setupJob;
    const generation = ++setupGeneration;
    setupCancelling = true;
    simulatorStatus("Cancelling Simulator setup…");
    sync();
    if (!job) return;
    try {
        await post({ action: "cancelSimulatorInstall", id: job });
    } catch (error) {
        if (generation !== setupGeneration) return;
        if (!missingJob(error)) {
            setupBusy = true;
            setupCancelling = false;
            setupJob = job;
            simulatorError(error);
            return;
        }
    }
    if (generation === setupGeneration) {
        setupBusy = false;
        setupCancelling = false;
        setupJob = undefined;
        simulatorStatus("Simulator setup cancelled.");
        sync();
    }
}

function browserError(error) {
    const message = error.message || String(error);
    chromiumStatus(message, true);
    report({ error: message, busy: false });
    sync();
}

async function finishLateBrowserCancellation(job) {
    const generation = browserSetupGeneration;
    const owns = () => generation === browserSetupGeneration && browserSetupCancelling && !browserSetupJob;
    if (job?.id) {
        try {
            await post({ action: "cancelBrowserInstall", id: job.id });
        } catch (error) {
            if (!owns()) return;
            if (!missingJob(error)) {
                browserSetupBusy = true;
                browserSetupCancelling = false;
                browserSetupJob = job.id;
                browserError(error);
                return;
            }
        }
    }
    if (!owns()) return;
    browserSetupBusy = false;
    browserSetupCancelling = false;
    browserSetupJob = undefined;
    browserRunPending = false;
    chromiumStatus("Chromium setup cancelled.");
    sync();
}

async function setupBrowser() {
    if (!standalone || config.mode !== "emulate" || browserSetupBusy) return;
    const url = $("#url").value.trim();
    if (!window.confirm("Download and set up Chromium for Device emulation? This is a large Chromium download and can use significant network data and disk space. The iOS Simulator needs no Chromium download.")) return;
    if (url) config.url = url;
    browserRunPending = !!url;
    const generation = ++browserSetupGeneration;
    browserSetupBusy = true;
    browserSetupCancelling = false;
    browserSetupJob = undefined;
    chromiumStatus("Starting Chromium setup…");
    sync();
    let ready = false;
    let job;
    let retainJob = false;
    try {
        job = await post({ action: "installBrowser", download: true });
        if (generation !== browserSetupGeneration) {
            await finishLateBrowserCancellation(job);
            return;
        }
        browserSetupJob = job.id;
        chromiumStatus("Downloading Chromium…");
        sync();
        for (;;) {
            if (generation !== browserSetupGeneration) return;
            job = await post({ action: "browserInstall", id: job.id });
            if (generation !== browserSetupGeneration) return;
            if (job.state === "ready") {
                if (!job.browser?.installed) throw Error("Chromium setup finished but the browser is unavailable.");
                browserInstalled = true;
                ready = true;
                break;
            }
            if (job.state === "error") throw Error(job.error || "Chromium setup failed.");
            await new Promise(resolve => setTimeout(resolve, 150));
        }
    } catch (error) {
        if (generation === browserSetupGeneration && !browserSetupCancelling && job?.state === "running" && job.id && !missingJob(error)) {
            browserSetupCancelling = true;
            sync();
            try {
                await post({ action: "cancelBrowserInstall", id: job.id });
            } catch (cancelError) {
                retainJob = !missingJob(cancelError);
            }
        }
        if (generation === browserSetupGeneration) browserError(error);
    } finally {
        if (!job && browserSetupCancelling && !browserSetupJob) await finishLateBrowserCancellation();
        else if (generation === browserSetupGeneration) {
            browserSetupBusy = retainJob;
            browserSetupCancelling = false;
            browserSetupJob = retainJob ? job.id : undefined;
            sync();
        }
    }
    if (ready && generation === browserSetupGeneration && !browserSetupCancelling) {
        chromiumStatus("Chromium is ready.");
        const retry = browserRunPending && config.mode === "emulate" && config.url.trim();
        browserRunPending = false;
        if (retry) await apply({}, true);
        else report({ busy: false });
    }
}

async function cancelBrowserSetup() {
    if (!browserSetupBusy || browserSetupCancelling) return;
    const job = browserSetupJob;
    const generation = ++browserSetupGeneration;
    browserSetupCancelling = true;
    browserRunPending = false;
    chromiumStatus("Cancelling Chromium setup…");
    sync();
    if (!job) return;
    try {
        await post({ action: "cancelBrowserInstall", id: job });
    } catch (error) {
        if (generation !== browserSetupGeneration) return;
        if (!missingJob(error)) {
            browserSetupBusy = true;
            browserSetupCancelling = false;
            browserSetupJob = job;
            browserError(error);
            return;
        }
    }
    if (generation === browserSetupGeneration) {
        browserSetupBusy = false;
        browserSetupCancelling = false;
        browserSetupJob = undefined;
        chromiumStatus("Chromium setup cancelled.");
        sync();
    }
}

async function move(delta) {
    if (!id) return;
    scroll += delta;
    if (scrolling) return;
    // The Simulator scrolls by dragging, so small wheel steps are batched
    // into one gesture instead of one drag per event.
    if (config.mode === "ios") {
        if (Math.abs(scroll) < 40) return;
        scrolling = true;
        const run = id;
        try {
            while (id === run && Math.abs(scroll) >= 40) {
                const dy = Math.trunc(scroll / 40) * 40;
                scroll -= dy;
                await post({ action: "scroll", id, dy });
            }
        } catch (error) {
            if (id === run) fail(error);
        } finally {
            scrolling = false;
        }
        return;
    }
    scrolling = true;
    const run = id;
    try {
        while (id === run && Math.abs(scroll) >= 1) {
            const dy = Math.trunc(scroll);
            scroll -= dy;
            await post({ action: "scroll", id, dy });
        }
    } catch (error) {
        if (id === run) fail(error);
    } finally {
        scrolling = false;
    }
}

screen.addEventListener("wheel", event => {
    if (event.ctrlKey) return;
    event.preventDefault();
    move(event.deltaY * screen.clientHeight / screen.getBoundingClientRect().height);
}, { passive: false });
screen.addEventListener("keydown", event => {
    if (!id || event.isComposing) return;
    if (event.metaKey || event.ctrlKey) {
        if (event.key !== "a") return;
        event.preventDefault();
        return command("key", { key: "Control+a" });
    }
    if (event.key.length === 1) {
        event.preventDefault();
        return command("text", { text: event.key });
    }
    if (/^(Backspace|Enter|Escape|Delete|Home|End|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|PageUp|PageDown)$/.test(event.key)) {
        event.preventDefault();
        command("key", { key: event.key });
    }
});
screen.addEventListener("paste", event => {
    if (!id) return;
    event.preventDefault();
    command("text", { text: event.clipboardData.getData("text/plain") });
});
screen.addEventListener("click", event => {
    if (!id) return;
    if (config.mode === "ios") {
        const rect = screen.getBoundingClientRect();
        const x = (event.clientX - rect.left) * screen.clientWidth / rect.width;
        const y = (event.clientY - rect.top) * screen.clientHeight / rect.height;
        return command("tap", { x: Math.round(x), y: Math.round(y) });
    }
    screen.focus();
    const rect = screen.getBoundingClientRect();
    const x = (event.clientX - rect.left) * screen.clientWidth / rect.width;
    const y = (event.clientY - rect.top) * screen.clientHeight / rect.height;
    command("tap", { x, y });
});

new ResizeObserver(fit).observe($("main"));
layout();
if (standalone) {
    form.hidden = output.hidden = false;
    form.onsubmit = event => {
        event.preventDefault();
        if (config.mode === "ios" && !config.simulator)
            return simulatorError(Error("Choose an installed Simulator."));
        apply({ url: $("#url").value }, true);
    };
    $("#mode").onchange = async event => {
        const mode = event.target.value;
        if (mode !== "ios") return apply({ mode }, !!config.url);
        resetRun();
        $("#hint").textContent = "Loading Simulators…";
        apply({ mode }, false);
        try {
            const selected = await loadInventory();
            if (config.mode !== "ios") return;
            if (!selected) {
                $("#hint").textContent = "Choose an installed Simulator.";
                return;
            }
            $("#hint").textContent = "";
            if (config.url.trim()) await apply({}, true);
        } catch (error) {
            if (config.mode !== "ios") return;
            $("#hint").textContent = "Couldn’t load Simulators";
            simulatorError(error);
        }
    };
    for (const key of ["device", "cpu", "network"]) {
        $("#" + key).onchange = event => {
            apply({ [key]: key === "cpu" ? Number(event.target.value) : event.target.value }, !!config.url);
        };
    }
    $("#simulator").onchange = event => chooseSimulator(event.target.value);
    $("#create-simulator").onclick = openCreateDialog;
    $("#cancel-create-simulator").onclick = () => $("#create-simulator-dialog").close();
    $("#create-simulator-model").onclick = () => {
        $("#create-simulator-dialog").close();
        setupSimulator($("#simulator-model").value);
    };
    $("#cancel-simulator-install").onclick = cancelSimulatorSetup;
    $("#setup-browser").onclick = setupBrowser;
    $("#cancel-browser-install").onclick = cancelBrowserSetup;
    $("#rotate").onclick = () => apply({ landscape: !config.landscape }, !!config.url);
    $("#skin").onclick = () => apply({ bare: !config.bare }, false);
    report({});
    loadBrowserStatus().catch(() => {});
} else {
    // The page can load before CreateAsync returns the embed ID to Rune.
    const announce = () => window.opencode?.postMessage({ ready: true });
    const handshake = setInterval(announce, 1000);
    window.addEventListener("opencode:message", ({ detail }) => {
        if (detail.action) return command(detail.action, detail.fields, detail.requestId);
        if (detail.canvas) document.documentElement.style.setProperty("--canvas", detail.canvas);
        if (detail.config) {
            clearInterval(handshake);
            apply(detail.config, detail.run, detail.requestId);
        }
    });
    announce();
}
