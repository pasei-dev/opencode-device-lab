const $ = selector => document.querySelector(selector);
const panel = crypto.randomUUID();
const devices = { mini: [375, 812], se: [375, 667], pro: [402, 874], pixel: [412, 915] };
const form = $("form");
const output = $("output");
const phone = $("#phone");
const screen = $("#screen");
const frame = $("#frame");
const standalone = location.hash !== "#rune" && !window.opencode?.postMessage;
let config = { mode: "emulate", device: "mini", landscape: false, bare: false, cpu: 1, network: "native", url: "" };
let id;
let busy = false;
let lastReport;
let scroll = 0;
let scrolling = false;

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

function sync() {
    const ios = config.mode === "ios";
    for (const key of ["mode", "device", "cpu", "network"]) $("#" + key).value = String(config[key]);
    for (const key of ["device", "cpu", "network", "rotate"]) $("#" + key).disabled = busy || ios;
    $("#show").hidden = !ios;
}

function layout() {
    const ios = config.mode === "ios";
    const [w, h] = devices[ios ? "mini" : config.device];
    phone.dataset.device = ios ? "ios" : config.device;
    phone.classList.toggle("landscape", config.landscape);
    phone.classList.toggle("bare", config.bare);
    phone.style.setProperty("--width", `${config.landscape ? h : w}px`);
    phone.style.setProperty("--height", `${config.landscape ? w : h}px`);
    $("#skin").textContent = config.bare ? "Show frame" : "Hide frame";
    frame.alt = ios ? "Safari in Apple Simulator" : "Emulated device preview";
    screen.setAttribute("aria-label", ios
        ? "Apple Simulator preview. Click to open Simulator."
        : "Emulated device preview. Click to tap, use arrow keys to scroll.");
    sync();
    fit();
}

async function post(data) {
    const response = await fetch("/api", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.error || "Preview unavailable");
    return result;
}

function lock(value) {
    busy = value;
    for (const control of form.elements) control.disabled = value;
    sync();
}

function fail(error) {
    lock(false);
    id = undefined;
    frame.hidden = true;
    $("#idle").hidden = false;
    $("#hint").textContent = "Couldn’t load page";
    report({ error: error.message, busy: false });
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
function command(action, fields = {}) {
    const run = id;
    if (!run) return;
    const request = async () => {
        if (id !== run) return;
        const history = action === "back" || action === "forward";
        if (history) navigating = true;
        try {
            const result = await post({ action, id: run, ...fields });
            if (id !== run) return;
            if (action === "screenshot") report({ notice: `Saved ${result.name} in Downloads` });
            if (action === "benchmark") {
                if (generation !== result.generation) throw Error("Page changed during the benchmark.");
                report({ generation, comparison: {
                    current: format(result.current), previous: result.previous && format(result.previous),
                } });
            }
        } catch (error) {
            if (id === run) report({ commandError: error.message });
        } finally {
            if (history) navigating = false;
        }
    };
    if (action === "benchmark") return request();
    inputQueue = inputQueue.then(request);
}
async function refresh(run) {
    if (run !== id) return;
    try {
        const data = await post({ action: "frame", id: run });
        if (id !== run) return;
        captureRetries = 0;
        const src = `data:image/${data.safari ? "png" : "jpeg"};base64,${data.image}`;
        if (frame.src !== src) frame.src = src;
        frame.hidden = false;
        $("#idle").hidden = true;
        if (busy) lock(false);
        if (data.url) {
            config.url = data.url;
            if (standalone && document.activeElement !== $("#url")) $("#url").value = data.url;
        }
        generation = data.generation;
        report({ busy: false, generation, url: data.url, back: data.back, forward: data.forward,
            metrics: data.safari ? undefined : format(data) });
        setTimeout(() => refresh(run), data.safari ? 750 : 400);
    } catch (error) {
        const capture = /capture screenshot/i.test(error.message);
        if (capture && ++captureRetries >= 3) {
            if (run === id) fail(error);
            return;
        }
        if (navigating || capture || /context was destroyed|navigation|navigating/i.test(error.message))
            return setTimeout(() => refresh(run), 400);
        if (run === id) fail(error);
    }
}

async function apply(next, run) {
    if (busy && run) return;
    if (next.mode === "ios") next = { ...next, device: "mini", cpu: 1, network: "native", landscape: false };
    config = { ...config, ...next };
    layout();
    if (!run || !config.url.trim()) return;
    lock(true);
    id = undefined;
    captureRetries = 0;
    scroll = 0;
    frame.hidden = true;
    $("#idle").hidden = false;
    $("#hint").textContent = config.mode === "ios" ? "Starting Safari…" : "Loading…";
    report({ busy: true });
    let url = config.url.trim();
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
        const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?([/?#]|$)/i.test(url);
        url = (local ? "http://" : "https://") + url;
    }
    try {
        const result = await post({ ...config, url, panel, action: "run" });
        id = result.id;
        refresh(id);
    } catch (error) {
        fail(error);
    }
}

async function move(delta) {
    if (!id || config.mode === "ios") return;
    scroll += delta;
    if (scrolling) return;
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
    if (!id || config.mode === "ios" || event.isComposing) return;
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
    if (!id || config.mode === "ios") return;
    event.preventDefault();
    command("text", { text: event.clipboardData.getData("text/plain") });
});
screen.addEventListener("click", event => {
    if (!id) return;
    if (config.mode === "ios") return command("show");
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
        apply({ url: $("#url").value }, true);
    };
    for (const key of ["mode", "device", "cpu", "network"]) {
        $("#" + key).onchange = event => {
            apply({ [key]: key === "cpu" ? Number(event.target.value) : event.target.value }, !!config.url);
        };
    }
    $("#rotate").onclick = () => apply({ landscape: !config.landscape }, !!config.url);
    $("#skin").onclick = () => apply({ bare: !config.bare }, false);
    $("#show").onclick = () => command("show");
    report({});
} else {
    // The page can load before CreateAsync returns the embed ID to Rune.
    const announce = () => window.opencode?.postMessage({ ready: true });
    const handshake = setInterval(announce, 1000);
    window.addEventListener("opencode:message", ({ detail }) => {
        if (detail.action) return command(detail.action);
        if (detail.canvas) document.documentElement.style.setProperty("--canvas", detail.canvas);
        if (detail.config) {
            clearInterval(handshake);
            apply(detail.config, detail.run);
        }
    });
    announce();
}
