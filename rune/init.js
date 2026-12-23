const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

module.exports = plugin.defineWindow((ctx) => {
    const Embeds = ctx.GetService("Embeds");
    const Layout = ctx.GetService("Layout");
    const Sessions = ctx.GetService("Sessions");
    const Theme = ctx.GetService("Theme");
    const Server = ctx.GetService("Server");
    const Dialog = ctx.GetService("Dialog");
    const App = ctx.GetService("App");
    const legacy = !!App.Arg("plugin-dir");
    const changed = ctx.CreateSignal();
    const panels = new Map();
    const pending = new Map();
    const agentRequests = new Map();
    const startupGenerations = new Map();
    let agentRequestSequence = 0;
    let disposed = false;
    const Process = ctx.GetService("Process");
    const Toast = ctx.GetService("Toast");
    const agentActions = [
        "frame", "tap", "text", "key", "button", "scroll", "back", "forward", "reload", "benchmark",
        "screenshot", "show",
    ];
    const nativeActions = [
        "status", "configure", "setup_chromium", "cancel_chromium_setup",
        "setup_ios", "cancel_ios_setup", "close",
    ];
    const devices = [
        { value: "mini", label: "iPhone 13 mini", notch: "notch" },
        { value: "se", label: "iPhone SE", notch: "none" },
        { value: "pro", label: "iPhone 16 Pro", notch: "dynamic-island" },
        { value: "pixel", label: "Pixel 7", notch: "punch-hole" },
    ];
    const menus = {
        device: { label: "Emulated device", options: devices },
        cpu: { label: "CPU slowdown", options: [
            { value: "1", label: "CPU 1×" }, { value: "4", label: "CPU 4×" },
            { value: "6", label: "CPU 6×" },
        ] },
        network: { label: "Network", options: [
            { value: "native", label: "Full speed" }, { value: "4g", label: "4G · 100 ms" },
        ] },
    };

    async function rpc(method, input = {}, timeout = 30, directory = "") {
        const response = await Server.RpcAsync("device-lab", method, input, {
            timeout, server: "local", ...(directory ? { directory } : {}),
        });
        const body = response.json;
        if (!response.ok) {
            throw Object.assign(
                Error(body?.error?.message || body?.message || response.error || `Device Lab ${method} failed.`),
                { code: body?.error?.code || body?.error?.type || body?.code || body?.type },
            );
        }
        return body?.output ?? body?.data?.output ?? {};
    }

    const missingJob = error => error.code === "job-not-found";

    function settleAgentRequest(requestId, error, value) {
        const request = agentRequests.get(requestId);
        if (!request) return false;
        agentRequests.delete(requestId);
        if (request.timer) task.cancel(request.timer);
        request.timer = undefined;
        const state = panels.get(request.sessionId);
        if (state?.openRequestId === requestId) state.openRequestId = "";
        if (state && request.action === "benchmark") state.testing = false;
        if (error) request.reject(error);
        else request.resolve(value);
        return true;
    }

    function failAgentRequests(sessionId, error) {
        for (const [requestId, request] of agentRequests) {
            if (request.sessionId === sessionId) settleAgentRequest(requestId, error);
        }
    }

    function agentRequestPending(sessionId) {
        for (const request of agentRequests.values()) if (request.sessionId === sessionId) return true;
        return false;
    }

    function beginAgentRequest(sessionId, action, timeout = 25) {
        if (disposed) throw Error("Device Lab is shutting down.");
        const requestId = `agent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${++agentRequestSequence}`;
        const request = { sessionId, action, timer: undefined };
        request.response = new Promise((resolve, reject) => {
            Object.assign(request, { resolve, reject });
            agentRequests.set(requestId, request);
            request.timer = task.delay(timeout, () => {
                request.timer = undefined;
                settleAgentRequest(requestId,
                    Error("Device Lab is still working. Retry after the visible panel finishes."));
            });
        });
        return { requestId, response: request.response };
    }

    function send(state, run, requestId = "") {
        const ok = Embeds.PostMessage(state.embed, {
            config: state.config, run, canvas: Theme.Resolve("bg-weak"),
            ...(run && requestId ? { requestId } : {}),
        });
        if (ok && run) {
            state.busy = true;
            state.metrics = undefined;
            state.comparison = undefined;
            state.live = false;
            state.error = "";
            state.device = undefined;
        }
        if (!ok) {
            state.ready = false;
            state.message = "Connection lost";
            if (requestId) settleAgentRequest(requestId, Error("Device Lab panel connection was lost."));
        }
        changed.Fire();
        return ok;
    }

    Theme.Changed.Connect(() => {
        for (const state of panels.values()) {
            if (state.ready) Embeds.PostMessage(state.embed, { canvas: Theme.Resolve("bg-weak") });
        }
    });
    Embeds.Message.Connect((id, message) => {
        for (const state of panels.values()) {
            if (state.embed !== id || !message) continue;
            if (message.requestId) {
                const request = agentRequests.get(message.requestId);
                if (!request || request.sessionId !== state.sessionId) continue;
                if (message.result?.device) state.device = message.result.device;
                if (message.result?.imageParts) {
                    request.image = { expected: message.result.imageParts, parts: [], result: message.result };
                    continue;
                }
                if (message.imagePart !== undefined) {
                    if (!request.image) continue;
                    request.image.parts.push(message.image);
                    if (request.image.parts.length < request.image.expected) continue;
                    const { imageParts, ...result } = request.image.result;
                    settleAgentRequest(message.requestId, null,
                        { ...result, image: request.image.parts.join("") });
                    changed.Fire();
                    return;
                }
                settleAgentRequest(message.requestId,
                    message.error ? Error(String(message.error)) : null, message.result ?? {});
                changed.Fire();
                return;
            }
            if (message.ready) {
                state.ready = true;
                state.busy = false;
                const requestId = state.openRequestId || "";
                state.openRequestId = "";
                send(state, !!state.config.url, requestId);
                // An explicit Simulator skips the mode-change inventory load,
                // so the picker would offer only "Create Simulator…".
                if (state.config.mode === "ios" && !state.simulators.length)
                    task.spawn(() => refreshSimulators(state).catch(() => {}));
                return;
            }
            if (message.notice) {
                Toast.Info("Device Lab", message.notice);
                return;
            }
            if (message.error) {
                state.testing = false;
                state.comparison = undefined;
                state.live = false;
                state.busy = false;
                state.metrics = undefined;
                state.error = message.error;
                changed.Fire();
                continue;
            }
            if (message.comparison || message.commandError) {
                state.testing = false;
                state.comparison = message.comparison;
                if (message.commandError) Toast.Error("Device Lab", message.commandError);
                changed.Fire();
                return;
            }
            if (message.generation !== state.generation) {
                state.testing = false;
                state.comparison = undefined;
                state.generation = message.generation;
            }
            if (message.url && message.url !== state.config.url) {
                if (!state.editor.Focused() || state.editor.Text() === state.config.url) state.editor.SetText(message.url);
                state.config.url = message.url;
                state.comparison = undefined;
            }
            state.back = message.back;
            state.forward = message.forward;
            state.live = !message.busy && !message.error;
            state.busy = !!message.busy;
            state.metrics = message.metrics;
            if (message.device) state.device = message.device;
            state.error = message.error || "";
            changed.Fire();
        }
    });
    Embeds.Changed.Connect(id => {
        for (const state of panels.values()) {
            if (state.embed !== id) continue;
            const status = Embeds.State(id);
            if (status.status === "error" || status.status === "unavailable") {
                state.ready = false;
                state.message = "Companion offline";
                failAgentRequests(state.sessionId, Error(state.message));
                changed.Fire();
            }
        }
    });

    function stopChild(child) {
        if (!child?.Running()) return;
        try {
            child.Write("", true);
        } catch {
            // The child can exit between Running() and Write().
        }
    }

    function stopPanelCompanion(state) {
        if (state?.rpc) task.spawn(() => rpc("companionStop", { sessionId: state.sessionId }).catch(() => {}));
        else stopChild(state?.child);
    }

    function dispose(sessionId) {
        failAgentRequests(sessionId, Error("Device Lab panel closed."));
        const state = panels.get(sessionId);
        panels.delete(sessionId);
        pending.delete(sessionId);
        if (state?.embed) Embeds.Close(state.embed);
        if (state?.installJob) {
            const job = state.installJob;
            state.cancelled = true;
            task.spawn(() => rpc("cancelSimulatorInstall", { id: job }).catch(() => {}));
        }
        if (state?.browserJob) {
            const job = state.browserJob;
            state.browserCancelled = true;
            task.spawn(() => rpc("cancelBrowserInstall", { id: job }).catch(() => {}));
        }
        stopPanelCompanion(state);
    }
    ctx.Disposing.Connect(() => {
        disposed = true;
        for (const sessionId of panels.keys()) dispose(sessionId);
        for (const requestId of [...agentRequests.keys()])
            settleAgentRequest(requestId, Error("Device Lab is shutting down."));
    });

    async function openEmbed(state, origin) {
        if (panels.get(state.sessionId) !== state) return;
        try {
            const id = await Embeds.CreateAsync({
                url: origin + "#rune", title: "Device Lab", backgroundColor: "bg-weak",
            });
            if (panels.get(state.sessionId) !== state) return Embeds.Close(id);
            state.embed = id;
            state.message = "";
        } catch (error) {
            if (panels.get(state.sessionId) !== state) return;
            state.message = error.message || String(error);
            failAgentRequests(state.sessionId, error);
            stopPanelCompanion(state);
        }
        changed.Fire();
    }

    function legacyConnect(state) {
        const child = Process.Spawn({
            program: "/bin/sh",
            args: ["-c", 'cd -P "$HOME/Library/Application Support/rune-opencode/plugins/device-lab" && cd .. && exec node server.js --managed'],
            env: { PLAYWRIGHT_BROWSERS_PATH: "0", PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" },
            keepStdin: true,
        });
        state.child = child;
        let output = "";
        let opened = false;
        child.Output.Connect((stream, text) => {
            if (opened || stream !== "stdout" || panels.get(state.sessionId) !== state) return;
            output += text;
            const match = output.match(/Device Lab: (http:\/\/127\.0\.0\.1:\d+\/)/);
            if (!match) return;
            opened = true;
            task.spawn(() => openEmbed(state, match[1]));
        });
        child.Exited.Connect(() => {
            if (panels.get(state.sessionId) !== state) return;
            state.ready = false;
            state.testing = false;
            state.message ||= "Companion stopped. Check Node and Playwright.";
            failAgentRequests(state.sessionId, Error(state.message));
            changed.Fire();
        });
    }

    function connect(sessionId) {
        if (panels.has(sessionId)) return;
        const request = pending.get(sessionId);
        const address = typeof request === "string" ? request : request?.config?.url || "";
        pending.delete(sessionId);
        const startupGeneration = (startupGenerations.get(sessionId) ?? 0) + 1;
        startupGenerations.set(sessionId, startupGeneration);
        const state = {
            sessionId, embed: "", message: "", editor: ctx.CreateEditor(address),
            config: {
                mode: "emulate", device: "mini", simulator: "", cpu: 1, network: "native", landscape: false, bare: false,
                ...(request && typeof request === "object" ? request.config : {}), url: address,
            },
            openRequestId: request && typeof request === "object" ? request.requestId || "" : "",
            simulators: [], deviceTypes: [], inventoryGeneration: 0,
            installing: false, installCancelling: false, installJob: "", cancelled: false, installGeneration: 0,
            browserInstalled: null, browserInstalling: false, browserCancelling: false, browserJob: "", browserCancelled: false, browserGeneration: 0, browserJobView: null, rpc: false,
            simulatorJobView: null,
            device: undefined,
            ready: false, busy: false, testing: false, error: "",
        };
        panels.set(sessionId, state);
        try {
            if (!Embeds.Available()) throw Error("Web embeds are unavailable in this build.");
            if (legacy) {
                legacyConnect(state);
            } else {
                task.spawn(async () => {
                    try {
                        const { origin } = await rpc("companionStart", { sessionId }, 90);
                        if (panels.get(sessionId) !== state || startupGenerations.get(sessionId) !== startupGeneration) {
                            if (!panels.has(sessionId) && startupGenerations.get(sessionId) === startupGeneration)
                                await rpc("companionStop", { sessionId }).catch(() => {});
                            return;
                        }
                        state.rpc = true;
                        await openEmbed(state, origin);
                        await refreshBrowser(state);
                    } catch (error) {
                        if (panels.get(sessionId) !== state) return;
                        state.message = error.message || String(error);
                        failAgentRequests(sessionId, error);
                        changed.Fire();
                    }
                });
            }
        } catch (error) {
            state.message = error.message || String(error);
            failAgentRequests(sessionId, error);
        }
        changed.Fire();
    }

    function openPanel(sessionId, config, requestId = "") {
        const state = panels.get(sessionId);
        if (!state) {
            pending.set(sessionId, { config, requestId });
            Layout.OpenPanel("simulation", { sessionId });
            if (requestId) connect(sessionId);
            return;
        }
        Object.assign(state.config, config);
        state.editor.SetText(state.config.url);
        if (state.ready) {
            state.openRequestId = "";
            send(state, !!state.config.url, requestId);
        } else {
            if (requestId) state.openRequestId = requestId;
            changed.Fire();
        }
    }

    async function agentOpen(args, context) {
        const sessionId = context.targetSessionId || context.sessionId;
        if (!sessionId || typeof args.url !== "string" || !args.url.trim() || args.url.length > 2048)
            throw Error("Device Lab requires a session and a page URL of at most 2048 characters.");
        const config = {
            mode: args.mode ?? "emulate",
            device: args.device ?? "mini",
            cpu: args.cpu ?? 1,
            network: args.network ?? "native",
            landscape: args.landscape ?? false,
            url: args.url.trim(),
        };
        if (args.simulator !== undefined) config.simulator = args.simulator;
        if (!["emulate", "ios"].includes(config.mode) || !["mini", "se", "pro", "pixel"].includes(config.device)
            || ![1, 4, 6].includes(config.cpu) || !["native", "4g"].includes(config.network)
            || typeof config.landscape !== "boolean"
            || config.simulator !== undefined && (typeof config.simulator !== "string" || config.simulator.length > 36))
            throw Error("Device Lab received invalid preview settings.");
        if (config.mode === "ios") {
            if (config.device !== "mini" || config.cpu !== 1 || config.network !== "native" || config.landscape)
                throw Error("Device presets, throttling, and rotation apply only to Device emulation.");
            if (!config.simulator) {
                const inventory = await rpc("simulators");
                const configured = inventory.devices?.find(device =>
                    device.udid.toUpperCase() === String(inventory.configured).toUpperCase());
                if (!configured) throw Error("No Device Lab Simulator is configured. Open Device Lab and create or choose an iOS Simulator first.");
                config.simulator = configured.udid;
            }
        } else if (config.simulator) {
            throw Error("A Simulator UDID applies only to iOS Simulator mode.");
        }
        const state = panels.get(sessionId);
        if (agentRequestPending(sessionId) || state?.busy || state?.testing
            || state?.installing || state?.installCancelling || state?.browserInstalling || state?.browserCancelling)
            throw Error("Wait for the current Device Lab run to finish before opening another address.");
        if (state && !state.ready && state.message) dispose(sessionId);
        // Booting the Simulator and starting Safari the first time outlasts a
        // preview action; the panel keeps working after a longer wait.
        const request = beginAgentRequest(sessionId, "open", config.mode === "ios" ? 120 : 25);
        try {
            openPanel(sessionId, config, request.requestId);
        } catch (error) {
            settleAgentRequest(request.requestId, error);
        }
        const opened = await request.response;
        return { sessionId, ...opened };
    }

    function jobStatus(view) {
        if (!view) return null;
        return { ...view, ...(view.progress ? { progress: { ...view.progress } } : {}) };
    }

    function panelStatus(sessionId, state) {
        return {
            ready: !!state?.ready, live: !!state?.live, busy: !!state?.busy, testing: !!state?.testing,
            pending: agentRequestPending(sessionId),
            installing: !!state?.installing, installCancelling: !!state?.installCancelling,
            browserInstalling: !!state?.browserInstalling, browserCancelling: !!state?.browserCancelling,
            message: state?.message || "", error: state?.error || "",
            config: state ? { ...state.config } : null,
            browserInstalled: state?.browserInstalled ?? null,
            browserJob: jobStatus(state?.browserJobView), simulatorJob: jobStatus(state?.simulatorJobView),
            simulators: state?.simulators ?? [], deviceTypes: state?.deviceTypes ?? [],
            device: state?.device ? {
                ...state.device,
                notch: { ...state.device.notch },
                safeArea: { ...state.device.safeArea },
                points: state.device.points ? { ...state.device.points } : undefined,
            } : null,
            metrics: state?.metrics, comparison: state?.comparison,
            back: !!state?.back, forward: !!state?.forward, generation: state?.generation ?? 0,
        };
    }

    function nativeResult(sessionId, action, state) {
        return { sessionId, action, result: panelStatus(sessionId, state) };
    }

    function assertNativeIdle(sessionId, state) {
        if (!state) throw Error("Open Device Lab with device_lab_open before using this action.");
        if (agentRequestPending(sessionId) || state.busy || state.testing)
            throw Error("Wait for the current Device Lab run to finish before changing the panel.");
    }

    function assertSetupIdle(sessionId, state) {
        assertNativeIdle(sessionId, state);
        if (state.installing || state.installCancelling || state.browserInstalling || state.browserCancelling)
            throw Error("Wait for the current Device Lab setup to finish or cancel it first.");
    }

    function agentIdentity(sessionId, context) {
        const session = Sessions.Get(sessionId, "local");
        return {
            sessionId,
            directory: session?.directory || context.directory || "",
            agentId: session?.agent || "",
        };
    }

    async function agentNativeAction(args, context) {
        const sessionId = context.targetSessionId || context.sessionId;
        if (!sessionId) throw Error("Device Lab requires a session.");
        const state = panels.get(sessionId);
        if (args.action === "status") return nativeResult(sessionId, args.action, state);
        if (args.action === "close") {
            dispose(sessionId);
            Layout.ClosePanel("simulation", { sessionId });
            return { sessionId, action: args.action, result: { closed: true } };
        }
        assertNativeIdle(sessionId, state);
        if (args.action === "configure") {
            const validators = {
                mode: value => ["emulate", "ios"].includes(value),
                device: value => ["mini", "se", "pro", "pixel"].includes(value),
                cpu: value => [1, 4, 6].includes(value),
                network: value => ["native", "4g"].includes(value),
                landscape: value => typeof value === "boolean",
                bare: value => typeof value === "boolean",
                simulator: value => typeof value === "string" && value.length <= 36,
            };
            if (!Object.hasOwn(validators, args.setting)) throw Error("Unknown Device Lab setting.");
            if (!validators[args.setting](args.value)) throw Error(`Invalid ${args.setting} setting.`);
            if (state.busy || state.testing || state.installing || state.installCancelling
                || state.browserInstalling || state.browserCancelling)
                throw Error("Wait for the current Device Lab setup to finish before changing settings.");
            if (args.setting === "simulator" && state.config.mode !== "ios")
                throw Error("Switch to iOS Simulator mode before selecting a Simulator.");
            const iosDefaults = { device: "mini", cpu: 1, network: "native", landscape: false };
            if (state.config.mode === "ios" && Object.hasOwn(iosDefaults, args.setting)
                && args.value !== iosDefaults[args.setting])
                throw Error("Device presets, throttling, and rotation apply only to Device emulation.");
            changeConfig(state, args.setting, args.value);
            return nativeResult(sessionId, args.action, state);
        }
        if (args.action === "setup_chromium") {
            if (args.download !== true) throw Error("Explicit Chromium download approval is required.");
            if (state.config.mode !== "emulate") throw Error("Switch to Device emulation before Chromium setup.");
            assertSetupIdle(sessionId, state);
            task.spawn(() => setupBrowser(state, agentIdentity(sessionId, context)));
            return nativeResult(sessionId, args.action, state);
        }
        if (args.action === "cancel_chromium_setup") {
            if (!state.browserInstalling || state.browserCancelling)
                throw Error("Chromium setup is not running or is already cancelling.");
            await cancelBrowserSetup(state);
            return nativeResult(sessionId, args.action, state);
        }
        if (args.action === "setup_ios") {
            if (typeof args.deviceType !== "string" || !args.deviceType.startsWith("com.apple.CoreSimulator.SimDeviceType.")
                || args.deviceType.length > 256)
                throw Error("iOS setup requires an Apple deviceType identifier.");
            if (typeof args.download !== "boolean")
                throw Error("iOS setup requires an explicit download boolean; true needs your approval.");
            if (state.config.mode !== "ios") throw Error("Switch to iOS Simulator mode before iOS setup.");
            assertSetupIdle(sessionId, state);
            task.spawn(() => setupIOS(state, {
                ...agentIdentity(sessionId, context), deviceType: args.deviceType, download: args.download,
            }));
            return nativeResult(sessionId, args.action, state);
        }
        if (args.action === "cancel_ios_setup") {
            if (!state.installing || state.installCancelling)
                throw Error("iOS setup is not running or is already cancelling.");
            await cancelIOS(state);
            return nativeResult(sessionId, args.action, state);
        }
        throw Error("Unknown Device Lab panel action.");
    }

    async function agentAction(args, context) {
        const sessionId = context.targetSessionId || context.sessionId;
        if (nativeActions.includes(args.action)) return agentNativeAction(args, context);
        if (!agentActions.includes(args.action)) throw Error("Unknown Device Lab panel action.");
        if (args.action === "tap" && (!Number.isFinite(args.x) || !Number.isFinite(args.y)))
            throw Error("Tap requires finite x and y coordinates.");
        if (args.action === "text" && (typeof args.text !== "string" || args.text.length > 4096))
            throw Error("Text action requires text of at most 4096 characters.");
        if (args.action === "key" && (typeof args.key !== "string" || !args.key || args.key.length > 32))
            throw Error("Key action requires a key of at most 32 characters.");
        if (args.action === "scroll" && !Number.isFinite(args.dy)) throw Error("Scroll requires a finite dy.");
        const state = panels.get(sessionId);
        if (!state?.ready || !state.embed || !state.live || state.busy || state.testing || agentRequestPending(sessionId)
            || state.installing || state.installCancelling || state.browserInstalling || state.browserCancelling)
            throw Error("Device Lab is not ready. Open the panel and wait for its first frame before running actions.");
        const fields = {};
        for (const key of ["x", "y", "text", "key", "dy", "image"])
            if (args[key] !== undefined) fields[key] = args[key];
        if (args.action === "button" && typeof args.value === "string") fields.name = args.value;
        if (fields.image !== undefined && typeof fields.image !== "boolean")
            throw Error("Frame image must be a boolean.");
        if (args.action === "frame") fields.image = fields.image ?? false;
        const request = beginAgentRequest(sessionId, args.action);
        try {
            if (!Embeds.PostMessage(state.embed, {
                action: args.action, fields, requestId: request.requestId,
            })) throw Error("Device Lab panel connection was lost.");
            if (args.action === "benchmark") {
                state.testing = true;
                changed.Fire();
            }
        } catch (error) {
            state.message = "Connection lost";
            state.testing = false;
            settleAgentRequest(request.requestId, error);
            changed.Fire();
        }
        const action = await request.response;
        if ((args.action === "screenshot" || args.action === "frame" && fields.image) && action.image) {
            const { image, ...metadata } = action;
            const evidence = args.action === "frame"
                ? { sessionId, ...metadata }
                : { sessionId, action: args.action, ...metadata };
            return { text: JSON.stringify(evidence), image,
                mimeType: args.action === "screenshot" || action.safari ? "image/png" : "image/jpeg" };
        }
        return { sessionId, action: args.action, result: action };
    }

    ctx.AddMcpTool({
        name: "device_lab_open",
        description: "Open the visible Device Lab panel for this session and load a URL. Resolves after the first frame is visible. Use rune_device_lab_action to drive that same panel. 'emulate' uses Chromium; 'ios' uses real Safari in Apple's Simulator and reuses the configured Simulator unless a UDID is supplied. Never downloads Chromium or an iOS runtime.",
        inputSchema: {
            type: "object",
            properties: {
                url: { type: "string", minLength: 1, maxLength: 2048 },
                mode: { type: "string", enum: ["emulate", "ios"] },
                device: { type: "string", enum: ["mini", "se", "pro", "pixel"] },
                simulator: { type: "string", maxLength: 36 },
                cpu: { type: "number", enum: [1, 4, 6] },
                network: { type: "string", enum: ["native", "4g"] },
                landscape: { type: "boolean" },
            },
            required: ["url"],
            additionalProperties: false,
        },
        call: agentOpen,
    });
    ctx.AddMcpTool({
        name: "device_lab_action",
        description: "Drive the visible Device Lab panel opened by rune_device_lab_open. Preview actions: frame, tap, text, key, button, scroll, back, forward, reload, benchmark, screenshot, show. In iOS Simulator mode button presses a hardware key named in value, such as volume-up, volume-down, mute or power. Native actions: status, configure, setup_chromium, cancel_chromium_setup, setup_ios, cancel_ios_setup, close. frame/status/screenshot return device {name,width,height,notch,safeArea}; tap coordinates use the frame's coordinate space, so keep UI clear of the notch and safe-area insets. Frame image=true returns evidence as an MCP image; screenshot returns a PNG and its Downloads name. setup_ios creates or reuses a Simulator for its deviceType. Setup starts a background job; poll status for progress. Download=true requires explicit user approval and host permission. Safari input stays in Apple Simulator.",
        inputSchema: {
            type: "object",
            properties: {
                action: { type: "string", enum: [...agentActions, ...nativeActions] },
                x: { type: "number" },
                y: { type: "number" },
                text: { type: "string", maxLength: 4096 },
                key: { type: "string", minLength: 1, maxLength: 32 },
                dy: { type: "number" },
                image: { type: "boolean" },
                setting: { type: "string", enum: ["mode", "device", "cpu", "network", "landscape", "bare", "simulator"] },
                value: {},
                download: { type: "boolean" },
                deviceType: { type: "string", minLength: 1, maxLength: 256 },
            },
            required: ["action"],
            additionalProperties: false,
        },
        call: agentAction,
    });

    async function refreshBrowser(state) {
        const status = await rpc("browserStatus");
        if (panels.get(state.sessionId) !== state) return;
        state.browserInstalled = status.installed;
        changed.Fire();
    }

    async function refreshSimulators(state, generation) {
        const inventoryGeneration = ++state.inventoryGeneration;
        const stale = () => panels.get(state.sessionId) !== state || inventoryGeneration !== state.inventoryGeneration
            || (generation !== undefined && generation !== state.installGeneration);
        let inventory;
        try {
            inventory = await rpc("simulators");
        } catch (error) {
            if (stale()) return false;
            throw error;
        }
        if (stale()) return false;
        state.simulators = inventory.devices ?? [];
        state.deviceTypes = inventory.deviceTypes ?? [];
        const selected = state.config.simulator || "";
        // Only fill an empty choice. An explicit UDID that is missing must reach
        // the run so the caller hears it is unavailable, not swap silently.
        if (!selected) {
            const configured = state.simulators.find(device => device.udid.toUpperCase() === inventory.configured);
            state.config.simulator = configured?.udid ?? "";
        }
        changed.Fire();
        return true;
    }

    async function finishLateBrowserCancellation(state, job) {
        const generation = state.browserGeneration;
        const owns = () => panels.get(state.sessionId) === state && generation === state.browserGeneration
            && state.browserCancelling && !state.browserJob;
        if (job?.id) {
            try {
                await rpc("cancelBrowserInstall", { id: job.id });
            } catch (error) {
                if (!owns()) return;
                if (!missingJob(error)) {
                    state.browserInstalling = true;
                    state.browserCancelling = false;
                    state.browserCancelled = false;
                    state.browserJob = job.id;
                    state.browserJobView = {
                        ...state.browserJobView, state: "running",
                        progress: { ...state.browserJobView?.progress, phase: "error", detail: error.message || String(error) },
                    };
                    Toast.Error("Device Lab", error.message || String(error));
                    changed.Fire();
                    return;
                }
            }
        }
        if (!owns()) return;
        state.browserInstalling = false;
        state.browserCancelling = false;
        state.browserCancelled = false;
        state.browserJob = "";
        state.browserJobView = {
            state: "error", error: "Chromium setup cancelled.", progress: { phase: "cancelled" },
        };
        changed.Fire();
    }

    async function cancelBrowserSetup(state) {
        if (!state.browserInstalling || state.browserCancelling) return;
        const generation = ++state.browserGeneration;
        const job = state.browserJob;
        state.browserCancelled = true;
        state.browserCancelling = true;
        state.browserJobView = {
            ...state.browserJobView, state: "running",
            progress: { ...state.browserJobView?.progress, phase: "cancelling" },
        };
        changed.Fire();
        if (!job) return;
        try {
            await rpc("cancelBrowserInstall", { id: job });
        } catch (error) {
            if (generation !== state.browserGeneration || panels.get(state.sessionId) !== state) return;
            if (!missingJob(error)) {
                state.browserInstalling = true;
                state.browserCancelling = false;
                state.browserCancelled = false;
                state.browserJob = job;
                state.browserJobView = {
                    ...state.browserJobView, state: "running",
                    progress: { ...state.browserJobView?.progress, phase: "error", detail: error.message || String(error) },
                };
                Toast.Error("Device Lab", error.message || String(error));
                changed.Fire();
                return;
            }
        }
        if (generation === state.browserGeneration && panels.get(state.sessionId) === state) {
            state.browserInstalling = false;
            state.browserCancelling = false;
            state.browserCancelled = false;
            state.browserJob = "";
            state.browserJobView = {
                state: "error", error: "Chromium setup cancelled.", progress: { phase: "cancelled" },
            };
            changed.Fire();
        }
    }

    async function setupBrowser(state, agent = null) {
        if (state.browserInstalling || state.browserCancelling) return;
        const generation = ++state.browserGeneration;
        state.browserInstalling = true;
        state.browserCancelling = false;
        state.browserCancelled = false;
        state.browserJob = "";
        state.browserJobView = { state: "running", progress: { phase: agent ? "waiting-approval" : "confirming" } };
        state.error = "";
        changed.Fire();
        let job;
        let retainJob = false;
        const current = () => generation === state.browserGeneration && panels.get(state.sessionId) === state;
        try {
            if (!agent) {
                const approved = await Dialog.ConfirmAsync({
                    title: "Download Chromium for Device emulation?",
                    body: "This large Playwright download uses significant network data and disk space. Nothing downloads without your approval. Apple Simulator does not need Chromium.",
                    confirmLabel: "Download Chromium",
                });
                if (!approved || state.browserCancelled || !current()) return;
            }
            job = agent
                ? await rpc("agentInstallBrowser", {
                    sessionId: agent.sessionId, download: true,
                    ...(agent.agentId ? { agent: agent.agentId } : {}),
                }, 300, agent.directory)
                : await rpc("installBrowser", { download: true });
            if (state.browserCancelled || !current()) {
                await finishLateBrowserCancellation(state, job);
                return;
            }
            state.browserJob = job.id;
            state.browserJobView = job;
            changed.Fire();
            while (job.state === "running" && !state.browserCancelled && current()) {
                await task.wait(1);
                if (state.browserCancelled || !current()) return;
                job = await rpc("browserInstall", { id: job.id });
                state.browserJobView = job;
                changed.Fire();
            }
            if (state.browserCancelled || !current()) return;
            state.browserJobView = job;
            if (job.state !== "ready") throw Error(job.error || "Chromium setup failed.");
            if (!job.browser?.installed) throw Error("Chromium setup returned no installed browser.");
            state.browserInstalled = true;
            Toast.Info("Device Lab", "Chromium is ready for Device emulation.");
            if (state.ready && state.config.url && state.config.mode !== "ios") send(state, true);
        } catch (error) {
            if (job?.state === "running" && current() && !state.browserCancelled && !missingJob(error)) {
                state.browserCancelling = true;
                changed.Fire();
                try {
                    await rpc("cancelBrowserInstall", { id: job.id });
                } catch (cancelError) {
                    retainJob = !missingJob(cancelError);
                }
            }
            if (!state.browserCancelled && current()) {
                state.error = error.message || String(error);
                state.browserJobView = {
                    ...state.browserJobView, state: "error", error: state.error,
                    progress: { ...state.browserJobView?.progress, phase: "error", detail: state.error },
                };
                Toast.Error("Device Lab", state.error);
            }
        } finally {
            if (!job && state.browserCancelling && !state.browserJob) await finishLateBrowserCancellation(state);
            else if (current()) {
                state.browserInstalling = retainJob;
                state.browserCancelling = false;
                state.browserJob = retainJob ? job.id : "";
                if (!job) state.browserJobView = {
                    state: "error", error: state.error || "Chromium setup cancelled.",
                    progress: state.error
                        ? { phase: "error", detail: state.error }
                        : { phase: "cancelled" },
                };
                changed.Fire();
            }
        }
    }

    async function finishLateIOSCancellation(state, job) {
        const generation = state.installGeneration;
        const owns = () => panels.get(state.sessionId) === state && generation === state.installGeneration
            && state.installCancelling && !state.installJob;
        if (job?.id) {
            try {
                await rpc("cancelSimulatorInstall", { id: job.id });
            } catch (error) {
                if (!owns()) return;
                if (!missingJob(error)) {
                    state.installing = true;
                    state.installCancelling = false;
                    state.cancelled = false;
                    state.installJob = job.id;
                    state.simulatorJobView = {
                        ...state.simulatorJobView, state: "running",
                        progress: { ...state.simulatorJobView?.progress, phase: "error", detail: error.message || String(error) },
                    };
                    Toast.Error("Device Lab", error.message || String(error));
                    changed.Fire();
                    return;
                }
            }
        }
        if (!owns()) return;
        state.installing = false;
        state.installCancelling = false;
        state.cancelled = false;
        state.installJob = "";
        state.simulatorJobView = {
            state: "error", error: "iOS setup cancelled.", progress: { phase: "cancelled" },
        };
        changed.Fire();
    }

    async function cancelIOS(state) {
        if (!state.installing || state.installCancelling) return;
        const generation = ++state.installGeneration;
        const job = state.installJob;
        state.cancelled = true;
        state.installCancelling = true;
        state.simulatorJobView = {
            ...state.simulatorJobView, state: "running",
            progress: { ...state.simulatorJobView?.progress, phase: "cancelling" },
        };
        changed.Fire();
        if (!job) return;
        try {
            await rpc("cancelSimulatorInstall", { id: job });
        } catch (error) {
            if (generation !== state.installGeneration || panels.get(state.sessionId) !== state) return;
            if (!missingJob(error)) {
                state.installing = true;
                state.installCancelling = false;
                state.cancelled = false;
                state.installJob = job;
                state.simulatorJobView = {
                    ...state.simulatorJobView, state: "running",
                    progress: { ...state.simulatorJobView?.progress, phase: "error", detail: error.message || String(error) },
                };
                Toast.Error("Device Lab", error.message || String(error));
                changed.Fire();
                return;
            }
        }
        if (generation === state.installGeneration && panels.get(state.sessionId) === state) {
            state.installing = false;
            state.installCancelling = false;
            state.cancelled = false;
            state.installJob = "";
            state.simulatorJobView = {
                state: "error", error: "iOS setup cancelled.", progress: { phase: "cancelled" },
            };
            changed.Fire();
        }
    }

    async function createSimulator(state) {
        if (state.installing || state.installCancelling || state.busy || state.testing)
            return;
        try {
            if (!state.deviceTypes.length && !await refreshSimulators(state)) return;
            const installed = new Set(state.simulators
                .filter(device => device.name.startsWith("Device Lab — "))
                .map(device => device.deviceTypeIdentifier));
            const deviceType = await Dialog.SelectAsync({
                title: "Create a Simulator",
                body: "Choose an iOS model. A model that is already set up is reused instead of duplicated. A missing iOS runtime is a large Apple download and asks first.",
                options: state.deviceTypes.map(type => ({
                    value: type.identifier,
                    label: `${type.name}${installed.has(type.identifier) ? " · already set up" : ""}`,
                })),
                placeholder: "Search models",
            });
            if (!deviceType) return;
            await setupIOS(state, null, deviceType);
        } catch (error) {
            if (panels.get(state.sessionId) === state) {
                state.error = error.message || String(error);
                changed.Fire();
            }
        }
    }

    async function setupIOS(state, agent = null, chosenType = "") {
        if (state.installing || state.installCancelling) return;
        const generation = ++state.installGeneration;
        state.installing = true;
        state.installCancelling = false;
        state.cancelled = false;
        state.installJob = "";
        state.simulatorJobView = {
            state: "running",
            progress: { phase: agent ? "checking" : "confirming" },
        };
        state.error = "";
        changed.Fire();
        let job;
        let retainJob = false;
        const current = () => generation === state.installGeneration && panels.get(state.sessionId) === state;
        try {
            if (!await refreshSimulators(state, generation) || state.cancelled || !current()) return;
            const deviceType = agent ? agent.deviceType : chosenType || await Dialog.SelectAsync({
                title: "Choose an iOS Simulator model",
                body: "Device Lab can create any model supported by Apple’s iOS runtimes.",
                options: state.deviceTypes.map(type => ({ value: type.identifier, label: type.name })),
                placeholder: "Search models",
            });
            if (!deviceType || state.cancelled || !current()) return;
            const type = state.deviceTypes.find(item => item.identifier === deviceType);
            if (!agent) {
                const existing = state.simulators.find(device => device.name.startsWith("Device Lab — ")
                    && device.deviceTypeIdentifier === deviceType);
                const approved = await Dialog.ConfirmAsync({
                    title: existing ? `Use ${type?.name ?? "Simulator"}?` : `Create ${type?.name ?? "Simulator"}?`,
                    body: existing
                        ? "This model is already set up. Device Lab will select the existing Simulator instead of creating another one."
                        : "Device Lab will create and select this Simulator. If no compatible runtime is installed, Apple’s large iOS runtime will be downloaded.",
                    confirmLabel: existing ? "Use Simulator" : "Create Simulator",
                });
                if (!approved || state.cancelled || !current()) return;
            }
            if (agent?.download) {
                state.simulatorJobView = { state: "running", progress: { phase: "waiting-approval" } };
                changed.Fire();
            }
            job = agent
                ? await rpc("agentInstallSimulator", {
                    sessionId: agent.sessionId, deviceType, download: agent.download,
                    ...(agent.agentId ? { agent: agent.agentId } : {}),
                }, 300, agent.directory)
                : await rpc("installSimulator", { deviceType, download: true });
            if (state.cancelled || !current()) {
                await finishLateIOSCancellation(state, job);
                return;
            }
            state.installJob = job.id;
            state.simulatorJobView = job;
            changed.Fire();
            while (job.state === "running" && !state.cancelled && current()) {
                await task.wait(1);
                if (state.cancelled || !current()) return;
                job = await rpc("simulatorInstall", { id: job.id });
                state.simulatorJobView = job;
                changed.Fire();
            }
            if (state.cancelled || !current()) return;
            state.simulatorJobView = job;
            if (job.state !== "ready") throw Error(job.error || "Simulator setup failed.");
            state.config.simulator = job.device.udid;
            if (!await refreshSimulators(state, generation) || !current()) return;
            Toast.Info("Device Lab", `${job.device.name} is ready.`);
            if (!current()) return;
            if (state.ready && state.config.url) send(state, true);
        } catch (error) {
            if (job?.state === "running" && current() && !state.cancelled && !missingJob(error)) {
                state.installCancelling = true;
                changed.Fire();
                try {
                    await rpc("cancelSimulatorInstall", { id: job.id });
                } catch (cancelError) {
                    retainJob = !missingJob(cancelError);
                }
            }
            if (!state.cancelled && current()) {
                state.error = error.message || String(error);
                state.simulatorJobView = {
                    ...state.simulatorJobView, state: "error", error: state.error,
                    progress: { ...state.simulatorJobView?.progress, phase: "error", detail: state.error },
                };
                Toast.Error("Device Lab", state.error);
            }
        } finally {
            if (!job && state.installCancelling && !state.installJob) await finishLateIOSCancellation(state);
            else if (current()) {
                state.installing = retainJob;
                state.installCancelling = false;
                state.installJob = retainJob ? job.id : "";
                if (!job) state.simulatorJobView = {
                    state: "error", error: state.error || "iOS setup cancelled.",
                    progress: state.error
                        ? { phase: "error", detail: state.error }
                        : { phase: "cancelled" },
                };
                changed.Fire();
            }
        }
    }

    function changeConfig(state, key, value) {
        const config = state.config;
        if (state.busy || state.testing || state.installing || state.installCancelling
            || state.browserInstalling || state.browserCancelling || config[key] === value) return;
        config[key] = value;
        if (key === "mode") {
            state.device = undefined;
            state.metrics = undefined;
            state.comparison = undefined;
            state.live = false;
            state.back = false;
            state.forward = false;
        }
        if (key === "simulator") state.device = undefined;
        if (key === "simulator") {
            changed.Fire();
            if (!value) return;
            task.spawn(async () => {
                const current = () => panels.get(state.sessionId) === state && config.mode === "ios"
                    && config.simulator === value && !state.busy && !state.testing
                    && !state.installing && !state.installCancelling
                    && !state.browserInstalling && !state.browserCancelling;
                try {
                    if (value) await rpc("selectSimulator", { udid: value });
                } catch (error) {
                    if (!legacy) {
                        if (current()) {
                            state.error = error.message || String(error);
                            changed.Fire();
                        }
                        return;
                    }
                }
                if (current() && state.ready && config.url) send(state, true);
            });
            return;
        }
        if (key === "mode" && value === "ios") {
            Object.assign(config, { device: "mini", cpu: 1, network: "native", landscape: false, simulator: "" });
            changed.Fire();
            task.spawn(async () => {
                try {
                    if (!await refreshSimulators(state)) return;
                } catch (error) {
                    if (!legacy) {
                        if (panels.get(state.sessionId) === state && config.mode === "ios"
                            && !state.busy && !state.testing && !state.installing && !state.installCancelling
                            && !state.browserInstalling && !state.browserCancelling) {
                            state.error = error.message || String(error);
                            changed.Fire();
                        }
                        return;
                    }
                }
                if (panels.get(state.sessionId) === state && config.mode === "ios"
                    && !state.busy && !state.testing && !state.installing && !state.installCancelling
                    && !state.browserInstalling && !state.browserCancelling && state.ready && config.url
                    && config.simulator) send(state, true);
                else if (panels.get(state.sessionId) === state && state.ready) send(state, false);
                else changed.Fire();
            });
            return;
        }
        if (state.ready) send(state, key !== "bare" && !!config.url);
        else changed.Fire();
    }

    function simulatorLabel(device) {
        const name = String(device.name ?? "");
        const clean = name.startsWith("Device Lab — ")
            ? `${name.slice("Device Lab — ".length)} (Device Lab)` : name;
        return device.runtimeName ? `${clean} · ${device.runtimeName}` : clean;
    }

    function notchName(kind) {
        return { notch: "notch", "dynamic-island": "Dynamic Island", "punch-hole": "punch-hole" }[kind] ?? "";
    }

    function modeLine(state) {
        const config = state.config;
        if (config.mode === "ios") {
            const selected = state.simulators.find(device =>
                device.udid.toUpperCase() === String(config.simulator).toUpperCase());
            if (!selected) return state.simulators.length
                ? { text: "Real Safari · choose an installed Simulator", help: "Pick an installed iOS Simulator, or create one for another model." }
                : { text: "Real Safari · no Simulator installed", help: "Create a Simulator to use real Safari. A compatible runtime is reused; a missing runtime asks before downloading." };
            const kind = state.device?.notch?.kind ?? "";
            return {
                text: `Real Safari · ${selected.name.replace(/^Device Lab — /, "")} · ${selected.runtimeName}${kind && kind !== "none" ? ` · ${notchName(kind)}` : ""}`,
                help: state.device?.safeArea
                    ? `The cutout covers the top ${Math.round(state.device.safeArea.top)} pixels of the ${state.device.width}×${state.device.height} screenshot. Tap the preview to use the Simulator app.`
                    : "Safari runs live in this pane. Click to tap, type to fill a field, and scroll to swipe.",
            };
        }
        const preset = devices.find(item => item.value === config.device) ?? devices[0];
        const device = state.device;
        const size = device ? `${device.width}×${device.height}` : "";
        const kind = device?.notch?.kind;
        return {
            text: `Chromium · ${preset.label}${size ? ` · ${size}` : ""}${kind ? ` · ${notchName(kind)}` : ""}`,
            help: kind && kind !== "none" && device?.safeArea?.top > 0
                ? `The ${notchName(kind)} covers the top ${Math.round(device.safeArea.top)} px. Keep controls below it.`
                : "Throttled Chromium preview with device presets and performance metrics.",
        };
    }

    function simulatorPicker(state, view, disabled) {
        if (!state.simulators.length) {
            return ui.button({
                key: "device-lab-create-simulator", text: "Create Simulator…", icon: "plus", size: "small",
                variant: "outline", disabled,
                help: "Create a Simulator for real Safari. A compatible runtime is reused; a missing runtime asks before downloading.",
                onPress: view.Handler(() => createSimulator(state)),
            });
        }
        return ui.select({
            key: "device-lab-ios-device", label: "Simulator", value: state.config.simulator || "",
            options: [
                { value: "", label: "Choose Simulator" },
                ...state.simulators.map(device => ({ value: device.udid, label: simulatorLabel(device) })),
                { value: "__create", label: "Create Simulator…" },
            ],
            disabled, grow: 1, minW: 150, maxW: 280,
            help: "Installed iOS Simulators. Create adds a model; a model already set up is reused, not duplicated.",
            onChange: view.Handler(event => event.value === "__create"
                ? createSimulator(state)
                : changeConfig(state, "simulator", event.value)),
        });
    }

    function toolbar(view, state, width) {
        const config = state.config;
        const ios = config.mode === "ios";
        const locked = !state.ready || state.busy || state.testing || state.installing || state.browserInstalling;
        const settingLocked = !!(state.busy || state.testing || state.installing || state.installCancelling
            || state.browserInstalling || state.browserCancelling);
        const command = action => Embeds.PostMessage(state.embed, { action });
        const icon = (name, label, action, pressed = false, disabled = locked) => ui.iconButton({
            key: name, icon: name, label, help: label, pressed, disabled,
            variant: "ghost-muted", size: name === "refresh" ? "large" : "small",
            helpSide: "top", onPress: disabled ? undefined : view.Handler(action),
        });
        function change(key, value) {
            changeConfig(state, key, value);
        }
        function select(key) {
            return ui.select({
                key: `device-lab-${key}`, ...menus[key], value: String(config[key]),
                disabled: settingLocked, minW: 0,
                w: { device: 132, cpu: 86, network: 116 }[key],
                help: {
                    device: "Change emulated device and reload",
                    cpu: "CPU slowdown · 1× is normal speed",
                    network: "Network · 4G limits downloads to 4 Mbps and uploads to 1 Mbps",
                }[key],
                onChange: view.Handler(event => change(key, key === "cpu" ? Number(event.value) : event.value)),
            });
        }
        function open() {
            if (locked) return;
            const address = state.editor.Text().trim();
            if (!address) return state.editor.Focus();
            config.url = address;
            send(state, true);
        }
        const modeButtons = [
            ui.button({
                key: "device-lab-emulate", text: "Emulate", size: "small",
                variant: ios ? "ghost" : "contrast", pressed: !ios, disabled: settingLocked,
                help: "Chromium preview with device presets, CPU and network throttling",
                onPress: view.Handler(() => change("mode", "emulate")),
            }),
            ui.button({
                key: "device-lab-mode", text: "iOS Simulator",
                label: ios ? "iOS Simulator, selected" : "iOS Simulator",
                size: "small", variant: ios ? "contrast" : "ghost", pressed: ios, disabled: settingLocked,
                help: "Real Safari in Apple's iOS Simulator",
                onPress: view.Handler(() => change("mode", "ios")),
            }),
        ];
        const line = modeLine(state);
        const header = ui.row({ w: "full", minW: 0, align: "center", gap: 6, wrap: true }, [
            ...modeButtons,
            ui.badge({ text: ios ? "Real Safari" : "Chromium", variant: ios ? "accent" : "subtle" }),
            ui.text(state.live ? "Live" : state.busy ? "Loading…" : state.ready ? "" : "Connecting…",
                { size: 11, color: "text-weak", grow: 1, minW: 0, textAlign: "end" }),
        ]);
        const addressRow = ui.row({ w: "full", minW: 0, align: "center", gap: 4, wrap: true }, [
            ...(!ios ? [
                icon("arrow-left", "Back", () => command("back"), false, locked || !state.back),
                icon("arrow-right", "Forward", () => command("forward"), false, locked || !state.forward),
            ] : []),
            ui.field({
                key: "address", editor: state.editor, label: "Page address", placeholder: "Enter a URL",
                icon: "globe", grow: 1, minW: 140, disabled: locked, onSubmit: view.Handler(open),
            }),
            state.busy ? ui.loader({ size: 16 }) : icon("refresh",
                config.url ? "Reload address" : "Open address", open),
            icon("download", "Save PNG to Downloads", () => command("screenshot"), false, locked || !state.live),
        ]);
        const frame = [
            ...(!ios ? [icon("outline-rotate-clockwise", "Rotate device and reload",
                () => change("landscape", !config.landscape), false, settingLocked)] : []),
            icon(config.bare ? "expand" : "collapse", config.bare ? "Show device frame" : "Hide device frame",
                () => change("bare", !config.bare), false, settingLocked),
        ];
        const device = ios ? simulatorPicker(state, view, settingLocked) : select("device");
        const extra = ios ? [
            ...(state.installing ? [ui.button({
                key: "device-lab-cancel-ios", text: "Cancel setup", size: "small", variant: "ghost",
                disabled: state.installCancelling,
                help: "Cancel the running Simulator installation",
                onPress: view.Handler(() => cancelIOS(state)),
            })] : []),
        ] : [
            select("cpu"), select("network"),
            ...(state.browserInstalled === false ? [ui.button({
                key: "device-lab-setup-browser",
                text: state.browserInstalling ? "Cancel Chromium setup" : "Set up Chromium",
                size: "small", variant: "ghost", disabled: !!(state.busy || state.testing || state.browserCancelling),
                help: state.browserInstalling ? "Cancel the running Chromium download" : "Approve the Playwright Chromium download for Device emulation",
                onPress: view.Handler(() => state.browserInstalling ? cancelBrowserSetup(state) : setupBrowser(state)),
            })] : []),
        ];
        const optionsRow = ui.row({ w: "full", minW: 0, align: "center", gap: 6, wrap: true },
            [device, ...frame, ...extra]);
        const info = ui.text(line.text, {
            size: 11, color: "text-weak", wrap: true, maxLines: 2, help: line.help, selectable: true,
        });
        return ui.col({ w: "full", px: 10, py: 8, gap: 6 }, [header, addressRow, optionsRow, info]);
    }

    function footer(view, state, width) {
        if (state.error) return [ui.text(state.error, {
            size: 12, wrap: true, maxLines: 3, px: 12, py: 8, color: "status-danger",
        })];
        const m = state.comparison?.current ?? state.metrics;
        if (!m) return [];
        const metrics = [
            ["ttfb", "TTFB", "Time to first byte"],
            ["fcp", "FCP", "First contentful paint"],
            ["lcp", "LCP", "Largest contentful paint"],
            ["load", "Load", "Page load"],
            ["cls", "CLS", "Cumulative layout shift"],
            ["overflow", "Overflow", "Horizontal overflow"],
        ];
        const columns = width >= 460 ? 6 : width >= 260 ? 3 : 2;
        const rows = [];
        rows.push(ui.row({ w: "full", align: "center", gap: 6 }, [
            ui.text(state.testing ? "Measuring 3 loads…" : state.comparison?.previous ? "Median · previous below" : state.comparison ? "Median of 3 loads" : "Live",
                { size: 12, grow: 1, color: "text-weak" }),
            ...(state.comparison ? [ui.button({
                text: "Live", size: "small", variant: "ghost",
                onPress: view.Handler(() => { state.comparison = undefined; changed.Fire(); }),
            })] : []),
            ui.button({
                text: "Benchmark", size: "small", variant: "ghost", disabled: !!state.testing,
                help: "Compare three fresh loads with the previous run at these settings",
                onPress: view.Handler(() => {
                    state.testing = Embeds.PostMessage(state.embed, { action: "benchmark" });
                    changed.Fire();
                }),
            }),
        ]));
        for (let i = 0; i < metrics.length; i += columns) {
            const cells = metrics.slice(i, i + columns).map(([key, title, help]) =>
                ui.col({ key, help, grow: 1, w: 0, minW: 0, gap: 2 }, [
                    ui.text(title, { size: 12, color: "text-weak" }),
                    ui.text(m[key], {
                        size: 13, weight: "medium", truncate: true,
                        color: key === "overflow" && parseFloat(m[key]) > 0 ? "status-danger" : "text-strong",
                    }),
                    ...(state.comparison?.previous ? [ui.text(state.comparison.previous[key], {
                        size: 12, color: "text-weak", help: "Previous median", truncate: true,
                    })] : []),
                ]));
            rows.push(ui.row({ w: "full", gap: 4 }, cells));
        }
        return [ui.col({ w: "full", px: 12, py: 8, gap: 8 }, rows)];
    }

    function downloadRows(state) {
        const rows = [];
        const labels = {
            starting: "Starting", confirming: "Waiting for confirmation", "waiting-approval": "Waiting for approval",
            checking: "Checking installation", downloading: "Downloading", verifying: "Verifying installation",
            creating: "Creating Simulator", cancelling: "Cancelling", ready: "Ready", error: "Failed",
            cancelled: "Cancelled",
        };
        const append = (key, label, active, cancelling, job) => {
            if (!active && !cancelling) return;
            const progress = job?.progress ?? { phase: "starting" };
            const percent = Number.isFinite(progress.percent)
                ? Math.min(100, Math.max(0, progress.percent)) : undefined;
            const phase = labels[progress.phase] ?? "Working";
            rows.push(ui.col({ key: `device-lab-${key}-progress`, px: 12, py: 6, gap: 4 }, [
                ui.row({ w: "full", align: "center", gap: 8 }, [
                    ui.text(`${label} · ${phase}${percent === undefined ? "" : ` · ${Math.round(percent)}%`}`, {
                        size: 12, grow: 1,
                    }),
                    ...(cancelling ? [ui.text("Cancelling…", { size: 12, color: "text-weak" })] : []),
                ]),
                ui.progressBar({
                    w: "full", height: 4, label: `${label} download progress`,
                    ...(percent === undefined ? { indeterminate: true } : { value: percent, max: 100 }),
                }),
                ...(progress.detail ? [ui.text(progress.detail, {
                    size: 11, wrap: true, maxLines: 2, color: "text-weak",
                })] : []),
            ]));
        };
        append("chromium", "Chromium", state.browserInstalling, state.browserCancelling, state.browserJobView);
        append("ios", "iOS", state.installing, state.installCancelling, state.simulatorJobView);
        return rows;
    }

    ctx.AddPanel({
        id: "simulation",
        title: "Device Lab",
        description: "Mobile simulation and performance",
        icon: "monitor",
        width: 540,
        transient: true,
        onFocus: props => connect(props.sessionId),
        onClose: props => dispose(props.sessionId),
        render: (view, props) => {
            changed.Version();
            const state = panels.get(props.sessionId);
            const embed = state?.embed;
            if (!state) return ui.text("Connecting…");
            return ui.col({ w: "full", h: "full", minH: 0 }, [
                toolbar(view, state, props.width ?? 540),
                ...downloadRows(state),
                ...(state.ready || !state.message ? [] : [ui.row({ align: "center", px: 12, py: 6, gap: 8 }, [
                    ui.text(state.message, { grow: 1, size: 12, wrap: true }),
                    ui.button({
                        text: "Reconnect", size: "small", variant: "ghost",
                        help: "Restart the companion",
                        onPress: view.Handler(() => {
                            dispose(props.sessionId);
                            return connect(props.sessionId);
                        }),
                    }),
                ])]),
                ...(embed ? [ui.embed({ key: embed, embed, w: "full", grow: 1, minH: 0, minW: 0 })] : []),
                ...footer(view, state, props.width ?? 540),
            ]);
        },
    });

    ctx.AddCommand({
        id: "open",
        title: "Device Lab: Open mobile preview",
        description: "Optionally pass a page URL",
        slash: { name: "device-lab", arguments: true },
        requiresSession: true,
        run: input => {
            const session = Sessions.Routed();
            if (!session) return;
            const address = input?.trim() || "";
            if (!address) {
                Layout.OpenPanel("simulation", { sessionId: session.id });
                return;
            }
            const state = panels.get(session.id);
            if (state?.busy || state?.testing || agentRequestPending(session.id)) {
                Toast.Info("Device Lab", "Wait for the current run to finish before opening another address.");
                return;
            }
            openPanel(session.id, { url: address });
        },
    });
});
