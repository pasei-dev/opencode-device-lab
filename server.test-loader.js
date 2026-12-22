const mocks = new URL("./server.test-mocks.js", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
    if (specifier === "playwright" || (specifier === "./ios.js" && context.parentURL?.endsWith("/server.js"))) {
        return { url: mocks, shortCircuit: true };
    }
    return nextResolve(specifier, context);
}
