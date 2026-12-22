export function observe() {
    let lcp = null;
    let cls = 0;
    let start = 0;
    let last = 0;
    let score = 0;
    new PerformanceObserver(list => {
        for (const entry of list.getEntries()) lcp = entry.startTime;
    }).observe({ type: "largest-contentful-paint", buffered: true });
    new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
            if (entry.hadRecentInput) continue;
            const time = entry.startTime;
            if (!score || time - last >= 1000 || time - start >= 5000) {
                start = time;
                score = 0;
            }
            last = time;
            score += entry.value;
            cls = Math.max(cls, score);
        }
    }).observe({ type: "layout-shift", buffered: true });
    window.deviceLabMetrics = () => {
        const nav = performance.getEntriesByType("navigation")[0];
        const root = document.documentElement;
        return {
            lcp, cls,
            fcp: performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? null,
            ttfb: nav?.responseStart || null,
            load: nav?.loadEventEnd || null,
            overflow: Math.max(0, root.scrollWidth - root.clientWidth),
        };
    };
}
