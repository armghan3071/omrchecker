// src/wrapper.js
import { ImageUtils } from './src/utils/image.js';

function createAbortError() {
    if (typeof DOMException === 'function') {
        return new DOMException('Aborted', 'AbortError');
    }
    const err = new Error('Aborted');
    err.name = 'AbortError';
    return err;
}

export class OMRChecker {
    constructor(config = {}) {
        this.worker = null;
        this._reqCounter = 0;
        this._pending = new Map(); // requestId -> { resolve, reject, onProgress, cleanup }
        // P5.4: worker capabilities arrive with INIT_DONE.
        this._capabilities = null;
        this._jobFiles = new Map(); // requestId -> Map(fileName -> File/Blob)

        // `cv` may be a URL string. A live main-thread cv object cannot be
        // structured-cloned into a Worker, so the worker loads OpenCV itself.
        let cvUrl = null;
        if (typeof config.cv === 'string') {
            cvUrl = config.cv;
        } else if (config.cv && typeof config.cv === 'object') {
            console.warn('[OMR] A main-thread cv instance cannot be cloned into a Web Worker; the worker will load OpenCV itself.');
        }
        cvUrl = cvUrl || config.cvUrl || null;

        // Relative URLs must be resolved against the PAGE: inside the module
        // worker `./opencv/x.js` would otherwise resolve against the worker URL.
        const absoluteUrl = (url) => {
            if (!url || typeof url !== 'string') return null;
            try {
                return new URL(url, globalThis.location?.href || import.meta.url).href;
            } catch (_) {
                return url;
            }
        };

        this.config = {
            cvUrl: absoluteUrl(cvUrl),
            // P4.1: optional self-hosted split build (opencv.esm.js + .wasm)
            cvEsmUrl: absoluteUrl(config.cvEsmUrl),
            wasmUrl: absoluteUrl(config.wasmUrl),
            // P4.2: optional override when the worker asset lives elsewhere
            workerUrl: config.workerUrl || null,
            includeOutputImages: Boolean(config.includeOutputImages),
            streamOnly: Boolean(config.streamOnly),
            outputImageFormat: config.outputImageFormat === 'blob' ? 'blob' : 'base64',
            // P4.4: no listener -> the worker skips encoding preview frames
            enableShowImage: Boolean(config.onShowImage),
            logLevel: config.logLevel || 'INFO',
            initTimeoutMs: config.initTimeoutMs ?? undefined,
            // P5.4: must match the worker's decode cap so both paths agree.
            maxDecodeDimension: config.maxDecodeDimension ?? 2400
        };

        this.onLog = typeof config.onLog === 'function'
            ? config.onLog
            : ((level, msg) => console.log(`[OMR] ${level}: ${msg}`));
        this.onShowImage = typeof config.onShowImage === 'function' ? config.onShowImage : null;
    }

    /**
     * P4.2: a dedicated, cacheable worker chunk instead of `?worker&inline`.
     * No blob: URL, so `worker-src 'self'` CSP deployments work.
     */
    init() {
        if (this.worker) return this.worker;

        this.onLog('INFO', 'Initializing OMR Worker...');

        if (this.config.workerUrl) {
            const base = globalThis.location?.href || import.meta.url;
            this.worker = new Worker(new URL(this.config.workerUrl, base), {
                type: 'module',
                name: 'omr-worker'
            });
        } else {
            // Vite rewrites this exact pattern into a separate ES module worker.
            this.worker = new Worker(new URL('./src/worker.mjs', import.meta.url), {
                type: 'module',
                name: 'omr-worker'
            });
        }

        this._attachWorkerHandlers();
        this.onLog('INFO', 'OMR Worker initialized.');
        return this.worker;
    }

    /** P4.3: load + compile OpenCV while the user is still framing a photo. */
    async preload() {
        this.init();
        const requestId = `omr-init-${++this._reqCounter}`;

        return new Promise((resolve, reject) => {
            this._pending.set(requestId, {
                resolve: () => resolve(true),
                reject,
                onProgress: null,
                cleanup: () => {}
            });

            try {
                this.worker.postMessage({
                    command: 'INIT',
                    requestId,
                    payload: { config: this.config }
                });
            } catch (err) {
                this._pending.delete(requestId);
                reject(err);
            }
        });
    }

    _attachWorkerHandlers() {
        this.worker.onmessage = (e) => {
            const { type, requestId, payload } = e.data || {};

            if (type === 'LOG') {
                this.onLog(payload.level, payload.message);
                return;
            }
            if (type === 'SHOW_IMAGE') {
                if (this.onShowImage) this.onShowImage(payload);
                return;
            }

            // P5.4: iOS < 16.4 - the worker has no OffscreenCanvas, so it asks
            // the main thread for one sheet's luma at a time.
            if (type === 'REQUEST_DECODE') {
                this._handleDecodeRequest(requestId, payload);
                return;
            }

            const pending = (requestId !== undefined && requestId !== null)
                ? this._pending.get(requestId)
                : null;
            if (!pending) return;

            if (type === 'INIT_DONE') {
                this._capabilities = payload?.capabilities || {};
                this._pending.delete(requestId);
                pending.cleanup?.();
                pending.resolve(true);
            } else if (type === 'DETECT_MARKERS_DONE' || type === 'WARP_QUAD_DONE') {
                this._pending.delete(requestId);
                this._jobFiles.delete(requestId);
                pending.cleanup?.();
                pending.resolve(payload);
            } else if (type === 'PROGRESS') {
                // P4.5: per-sheet streaming, resolved promise stays pending.
                // The chain keeps progress order even when raw previews need
                // an async main-thread encode.
                pending.chain = (pending.chain || Promise.resolve())
                    .then(async () => {
                        const [result] = await this._normalizeImages([payload?.result]);
                        if (pending.aborted) return;
                        if (typeof pending.onProgress === 'function') {
                            pending.onProgress({ ...payload, result });
                        }
                    })
                    .catch(() => {});
            } else if (type === 'ABORTED') {
                // The client promise was already rejected by the AbortSignal.
                this._pending.delete(requestId);
                this._jobFiles.delete(requestId);
                pending.cleanup?.();
            } else if (type === 'DONE') {
                this._pending.delete(requestId);
                this._jobFiles.delete(requestId);
                pending.cleanup?.();
                (pending.chain || Promise.resolve())
                    .then(async () => {
                        // `results` stays a plain Array for backwards compatibility
                        const raw = Array.isArray(payload?.results) ? payload.results : [];
                        const results = await this._normalizeImages(raw);
                        results.csvFiles = payload?.csvFiles || {};
                        pending.resolve(results);
                    })
                    .catch((err) => pending.reject(err));
            } else if (type === 'ERROR') {
                this._pending.delete(requestId);
                this._jobFiles.delete(requestId);
                pending.cleanup?.();
                pending.reject(new Error(payload?.message || 'OMR processing failed'));
            }
        };

        this.worker.onerror = (event) => {
            const message = event?.message || 'OMR worker crashed';
            if (event && typeof event.preventDefault === 'function') event.preventDefault();
            this._failAllPending(new Error(message));
        };

        this.worker.onmessageerror = () => {
            this._failAllPending(new Error('Failed to deserialize an OMR worker message'));
        };
    }

    /**
     * P5.4: encode any raw preview pixels the worker could not turn into a
     * Blob (no OffscreenCanvas). Unencodable payloads are passed through so a
     * missing canvas never loses grading results.
     */
    async _normalizeImages(items) {
        if (!Array.isArray(items)) return items;
        return await Promise.all(items.map(async (item) => {
            if (!item || typeof item !== 'object') return item;
            for (const key of ['markedImage', 'layoutImage']) {
                const value = item[key];
                if (!value || value.__omrRaw !== true) continue;
                try {
                    item[key] = await ImageUtils.blobFromRawRGBA(value);
                } catch (_) {
                    /* keep the raw descriptor */
                }
            }
            return item;
        }));
    }

    async _handleDecodeRequest(requestId, payload) {
        const name = payload?.name;
        try {
            const file = this._jobFiles.get(requestId)?.get(name);
            if (!file) throw new Error(`No source file named '${name}'`);

            const rawGray = await ImageUtils.decodeToGrayRaw(file, {
                maxDim: this.config.maxDecodeDimension
            });

            this.worker?.postMessage({
                type: 'DECODE_RESULT',
                requestId,
                payload: { name, rawGray }
            }, [rawGray.buffer]);
        } catch (err) {
            this.worker?.postMessage({
                type: 'DECODE_ERROR',
                requestId,
                payload: { name, message: err?.message || String(err) }
            });
        }
    }

    _failAllPending(error) {
        for (const { reject, cleanup } of this._pending.values()) {
            cleanup?.();
            reject(error);
        }
        this._pending.clear();
    }

    /**
     * P4.5: `setLayoutOrOptions` accepts either the legacy boolean or
     * `{ setLayout, evaluation, answerKeyCsv, answerKeyImage, tuningConfig,
     *    quality, onProgress, signal }`.
     *
     * P6.1: `template`, `evaluation`, `tuningConfig`, `marker`, `reference`,
     * `answerKeyCsv` and `answerKeyImage` may each be an object/string, a
     * File/Blob, or an http(s) URL.
     */
    async process(images, template, marker, setLayoutOrOptions = false) {
        const options = (setLayoutOrOptions && typeof setLayoutOrOptions === 'object')
            ? setLayoutOrOptions
            : { setLayout: Boolean(setLayoutOrOptions) };

        const {
            setLayout = false,
            evaluation = null,
            answerKeyCsv = null,
            answerKeyImage = null,
            // P6.1: a per-run tuningConfig here overrides `new OMRChecker({ tuningConfig })`.
            tuningConfig = null,
            quality = null,
            disableCropOnMarkers = false,
            onProgress = null,
            signal = null
        } = options;

        this.init();

        if (signal?.aborted) {
            return Promise.reject(createAbortError());
        }

        const requestId = `omr-${++this._reqCounter}`;

        const named = images.map((file, index) => ({
            name: file?.name || `image-${index + 1}.jpg`,
            file
        }));
        this._jobFiles.set(requestId, new Map(named.map((entry) => [entry.name, entry.file])));

        return new Promise((resolve, reject) => {
            let onAbort = null;

            const cleanup = () => {
                if (onAbort && signal && typeof signal.removeEventListener === 'function') {
                    signal.removeEventListener('abort', onAbort);
                }
            };

            this._pending.set(requestId, { resolve, reject, onProgress, cleanup });

            if (signal && typeof signal.addEventListener === 'function') {
                onAbort = () => {
                    const entry = this._pending.get(requestId);
                    if (!entry) return;
                    entry.aborted = true;
                    this._pending.delete(requestId);
                    cleanup();
                    // Cooperative cancel: the worker finishes the current sheet,
                    // stops, and keeps its compiled OpenCV instance warm.
                    this.worker?.postMessage({ command: 'ABORT', requestId });
                    reject(createAbortError());
                };
                signal.addEventListener('abort', onAbort, { once: true });
            }

            try {
                this.worker.postMessage({
                    command: 'START',
                    requestId,
                    payload: {
                        // P5.4: the worker decides whether it can decode (it
                        // owns the OffscreenCanvas question) and asks per sheet.
                        files: named.map(({ name, file }) => ({ name, content: file })),
                        template,
                        marker,
                        setLayout,
                        evaluation,
                        answerKeyCsv,
                        answerKeyImage,
                        tuningConfig,
                        quality,
                        disableCropOnMarkers,
                        config: this.config
                    }
                });
            } catch (err) {
                cleanup();
                this._pending.delete(requestId);
                reject(err);
            }
        });
    }

    /**
     * Detect 4 corner OMR fiducial markers and their boundary quad on a sheet image.
     */
    async detectMarkers(image, marker, { options = {}, includeWarped = false, pageDimensions = null } = {}) {
        this.init();
        const requestId = `omr-markers-${++this._reqCounter}`;
        const imageName = image?.name || 'sheet.jpg';
        const markerName = marker?.name || 'omr_marker.jpg';
        this._jobFiles.set(requestId, new Map([[imageName, image]]));

        return new Promise((resolve, reject) => {
            this._pending.set(requestId, {
                resolve,
                reject,
                onProgress: null,
                cleanup: () => {}
            });
            try {
                this.worker.postMessage({
                    command: 'DETECT_MARKERS',
                    requestId,
                    payload: {
                        image,
                        imageName,
                        marker,
                        markerName,
                        options,
                        includeWarped,
                        pageDimensions,
                        config: this.config,
                    }
                });
            } catch (err) {
                this._pending.delete(requestId);
                this._jobFiles.delete(requestId);
                reject(err);
            }
        });
    }

    /**
     * Perspective-crop a sheet image to 4 normalized [TL, TR, BL, BR] marker corners.
     */
    async warpToQuad(image, corners) {
        this.init();
        const requestId = `omr-warp-${++this._reqCounter}`;
        const imageName = image?.name || 'sheet.jpg';
        this._jobFiles.set(requestId, new Map([[imageName, image]]));

        return new Promise((resolve, reject) => {
            this._pending.set(requestId, {
                resolve,
                reject,
                onProgress: null,
                cleanup: () => {}
            });
            try {
                this.worker.postMessage({
                    command: 'WARP_QUAD',
                    requestId,
                    payload: {
                        image,
                        imageName,
                        corners,
                        config: this.config,
                    }
                });
            } catch (err) {
                this._pending.delete(requestId);
                this._jobFiles.delete(requestId);
                reject(err);
            }
        });
    }

    terminate() {
        if (this.worker) {
            this.worker.terminate();
            this.worker = null;
        }
        this._failAllPending(new Error('OMR worker terminated'));
    }
}
