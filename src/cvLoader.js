/**
 * src/cvLoader.mjs
 * P4.1/P4.2/P4.3: one OpenCV loader for classic and ES module workers.
 *
 * - Self-hosted split builds (`opencv.js` + `opencv_js.wasm`) are instantiated
 *   with WebAssembly.instantiateStreaming instead of parsing a 10.8 MB Base64
 *   loader, which is what made cold start slow and offline use impossible.
 * - Works in `{ type: 'module' }` workers, where calling importScripts()
 *   throws TypeError even though `typeof importScripts === 'function'`.
 */
import logger from './logger.js';

export const DEFAULT_CDN_CV_URL = 'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@5.0.0-release.1/dist/opencv.min.js';

/** Derive the ESM twin of a classic loader path (`opencv.js` -> `opencv.esm.js`). */
export function deriveEsmUrl(url) {
    if (typeof url !== 'string') return null;
    const match = url.match(/^(.*)\.js(\?.*)?$/);
    if (!match) return null;
    return `${match[1]}.esm.js${match[2] ?? ''}`;
}

/**
 * Pre-configure Emscripten's Module before the glue script runs, so a
 * self-hosted split .wasm is streamed instead of Base64-decoded.
 */
export function configureEmscriptenModule(wasmUrl, scope = globalThis, { streaming = true } = {}) {
    if (!wasmUrl) return null;

    const Module = {
        ...(scope.Module || {}),
        locateFile: (filePath, prefix) => (
            String(filePath).endsWith('.wasm') ? wasmUrl : `${prefix}${filePath}`
        )
    };

    // Streaming is the P4.1 default; hosts that need Emscripten's own loader
    // can pass `{ streaming: false }`.
    if (streaming) {
        Module.instantiateWasm = (imports, successCallback) => {
            const instantiate = (typeof WebAssembly.instantiateStreaming === 'function')
                ? WebAssembly.instantiateStreaming(fetch(wasmUrl, { credentials: 'same-origin' }), imports)
                    .catch(async () => {
                        // Hosts that serve .wasm as application/octet-stream make
                        // instantiateStreaming reject (iOS Safari, nginx defaults).
                        const buffer = await (await fetch(wasmUrl)).arrayBuffer();
                        return WebAssembly.instantiate(buffer, imports);
                    })
                : fetch(wasmUrl)
                    .then((res) => res.arrayBuffer())
                    .then((buffer) => WebAssembly.instantiate(buffer, imports));

            instantiate
                .then((output) => successCallback(output.instance, output.module))
                .catch((err) => logger.error(`WASM streaming instantiation failed: ${err.message}`));

            return {}; // asynchronous instantiation indicator for Emscripten
        };
    }

    scope.Module = Module;
    return Module;
}

/**
 * Load the OpenCV glue script in any worker flavour.
 * 1. importScripts (classic workers)
 * 2. dynamic import() (ES module workers, `opencv.esm.js`)
 * 3. fetch + Blob module (classic UMD file in a module worker)
 */
export async function loadOpenCvScript(url, scope = globalThis, { esmUrl = null } = {}) {
    if (!url) throw new Error('No OpenCV script URL configured.');

    logger.info(`[cv] loading ${url}`);

    // 1. Classic worker: importScripts is synchronous and the fastest path.
    if (typeof scope.importScripts === 'function') {
        try {
            scope.importScripts(url);
            if (scope.cv) return scope.cv;
        } catch (err) {
            logger.info(`[cv] importScripts unavailable: ${err.message}`);
            // Module workers expose importScripts but throw TypeError per spec,
            // so fall through to the module loaders below.
        }
    }

    // 2. Native ESM import - the generated opencv.esm.js resolves here.
    const esm = esmUrl || deriveEsmUrl(url);
    for (const candidateUrl of [esm, url]) {
        if (!candidateUrl) continue;
        try {
            logger.info(`[cv] import ${candidateUrl}`);
            const mod = await import(/* @vite-ignore */ candidateUrl);
            const candidate = mod?.default || mod?.cv || null;
            logger.info(`[cv] import ok, cv=${typeof candidate}`);
            if (candidate) {
                // Never await the thenable Module: this build's `.then` can
                // block the thread instead of settling. Expose it and let the
                // runtime poll for `.Mat` asynchronously.
                const value = (typeof candidate === 'function' && !candidate.Mat)
                    ? candidate(scope.Module || {})
                    : candidate;
                if (value && typeof value === 'object') scope.cv = value;
            }
            if (scope.cv?.Mat) return scope.cv;
        } catch (err) {
            // Not an ES module (classic UMD build): try the next strategy.
            logger.info(`[cv] import failed: ${err.message}`);
        }
    }

    // 3. UMD/IIFE opencv.js in a module worker: evaluate it as a Blob module.
    logger.info('[cv] fetching as text');
    const res = await fetch(url);
    if (!res.ok) {
        throw new Error(`Failed to fetch OpenCV script (${res.status}): ${url}`);
    }
    const code = (await res.text()).replace(/^\s*export\s+default[^\n]*$/gm, '');
    logger.info(`[cv] fetched ${code.length} chars`);
    const blob = new Blob(
        [`(function () {\n${code}\n}).call(self);\nexport default (typeof self !== 'undefined' ? self.cv : undefined);\n`],
        { type: 'text/javascript' }
    );
    const blobUrl = URL.createObjectURL(blob);
    logger.info('[cv] importing blob module');
    const mod = await import(/* @vite-ignore */ blobUrl);
    logger.info(`[cv] blob module loaded, default=${typeof mod?.default}, self.cv=${typeof scope.cv}`);
    // NOTE: the blob URL is intentionally not revoked: revoking while
    // Emscripten is still starting up stalls the worker thread.
    if (mod?.default) scope.cv = mod.default;

    if (!scope.cv) {
        throw new Error(`OpenCV script did not expose a cv object: ${url}`);
    }
    return scope.cv;
}

/**
 * Create an OpenCV runtime bound to a global scope (the worker's `self`).
 * - a single shared init promise (concurrent INIT/START never double-load)
 * - a timeout on WASM startup instead of hanging forever
 * - every exit path clears the poll interval and the timer
 */
export function createCvRuntime(scope = globalThis) {
    let cvReady = false;
    let cvInitPromise = null;

    const isReady = () => Boolean(scope.cv && scope.cv.Mat);

    async function init(config = {}) {
        if (cvReady && isReady()) return scope.cv;
        if (cvInitPromise) return cvInitPromise;

        const timeoutMs = config.initTimeoutMs ?? 30000;

                cvInitPromise = (async () => {

            configureEmscriptenModule(config.wasmUrl || null, scope);

            if (!scope.cv) {
                await loadOpenCvScript(
                    config.cvUrl || DEFAULT_CDN_CV_URL,
                    scope,
                    { esmUrl: config.cvEsmUrl || null }
                );
            }

            // A factory function can still be handed back; call it, but never
            // await a thenable (see loadOpenCvScript).
            if (typeof scope.cv === 'function' && !scope.cv.Mat) {
                const produced = scope.cv(scope.Module || {});
                if (produced && typeof produced === 'object') scope.cv = produced;
            }

            logger.info(`[cv] post-load: keys=${scope.cv ? Object.keys(scope.cv).length : 0} Mat=${typeof scope.cv?.Mat} calledRun=${scope.cv?.calledRun} then=${typeof scope.cv?.then}`);

            if (isReady()) {
                cvReady = true;
                return scope.cv;
            }

            await new Promise((resolve, reject) => {
                let settled = false;
                let pollId = null;
                let timerId = null;

                const finish = (err) => {
                    if (settled) return;
                    settled = true;
                    if (pollId !== null) clearInterval(pollId);
                    if (timerId !== null) clearTimeout(timerId);
                    if (err) reject(err);
                    else resolve();
                };

                timerId = setTimeout(
                    () => finish(new Error(`OpenCV WASM initialization timed out after ${timeoutMs}ms`)),
                    timeoutMs
                );

                if (scope.cv) {
                    const prev = scope.cv.onRuntimeInitialized;
                    scope.cv.onRuntimeInitialized = () => {
                        try {
                            if (typeof prev === 'function') prev();
                        } finally {
                            finish(null);
                        }
                    };
                }

                // @techstark/opencv-js@5+ sets self.cv to a Promise that
                // resolves with the initialized Module rather than mutating
                // self.cv in-place.
                if (typeof scope.cv?.then === 'function') {
                    scope.cv.then(
                        (resolved) => {
                            if (resolved && typeof resolved === 'object') scope.cv = resolved;
                            if (isReady()) finish(null);
                        },
                        (err) => finish(err instanceof Error ? err : new Error(String(err)))
                    );
                }

                pollId = setInterval(() => {
                    if (isReady()) finish(null);
                }, 50);
            });

            cvReady = true;
            logger.info('OpenCV Initialized.');
            return scope.cv;
        })().catch((err) => {
            cvInitPromise = null; // allow a retry after a transient network failure
            throw err;
        });

        return cvInitPromise;
    }

    return {
        init,
        isReady: () => cvReady && isReady(),
        reset() {
            cvReady = false;
            cvInitPromise = null;
        }
    };
}
