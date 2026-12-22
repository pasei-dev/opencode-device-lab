export function progressStream(report = () => {}, phase = "downloading") {
    let pending = "";
    let previous = "";
    const emit = line => {
        const detail = line.trim().slice(0, 240);
        if (!detail) return;
        const match = detail.match(/(\d+(?:\.\d+)?)\s*%/);
        const percent = match ? Math.min(100, Math.max(0, Number(match[1]))) : undefined;
        const key = `${percent ?? ""}\n${detail}`;
        if (key === previous) return;
        previous = key;
        report({ phase, detail, ...(percent === undefined ? {} : { percent }) });
    };
    const push = chunk => {
        pending += String(chunk);
        const lines = pending.split(/[\r\n]+/);
        pending = lines.pop() ?? "";
        for (const line of lines) emit(line);
    };
    const end = () => {
        if (pending) emit(pending);
        pending = "";
    };
    return { push, end };
}
