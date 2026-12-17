import { process_dir } from './entry.js';
import { VFS } from './utils/file.js';
import { ImageUtils } from './utils/image.js';
import { MatScope } from './utils/matScope.js';
import { CONFIG_DEFAULTS } from './defaults/config.js';
import { createDefaultCropOnMarkers } from './defaults/template.js';
import { CropOnMarkers } from './processors/CropOnMarkers.js';
import { createCvRuntime } from './cvLoader.js';
import logger from './logger.js';

// Setup Logger
logger.setCallback((level, message) => {
    self.postMessage({ type: 'LOG', payload: { level, message: String(message) } });
});

// TEMP-DIAGNOSTICS: surface worker console/uncaught errors on the page.
for (const level of ['log', 'warn', 'error']) {
    const original = self.console[level]?.bind(self.console);
    self.console[level] = (...args) => {
        try {
            self.postMessage({
                type: 'LOG',
                payload: { level: 'INFO', message: `[worker console.${level}] ` + args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ') }
            });
        } catch (_) { /* ignore */ }
        original?.(...args);
    };
}
self.addEventListener('unhandledrejection', (e) => {
    self.postMessage({ type: 'LOG', payload: { level: 'ERROR', message: `[unhandledrejection] ${e.reason?.message || e.reason}` } });
});
self.addEventListener('error', (e) => {
    self.postMessage({ type: 'LOG', payload: { level: 'ERROR', message: `[worker error] ${e.message}` } });
});

let workerConfig = { logLevel: 'INFO', enableShowImage: false };
logger.setLevel(workerConfig.logLevel);

// P4.3: one shared, timeout-protected runtime for INIT and START.
const runtime = createCvRuntime(self);

// P4.5: cooperative cancellation - the worker (and its warm WASM instance) stays alive.
const abortedJobs = new Set();

/** P5.4: iOS < 16.4 has no worker OffscreenCanvas. */
function workerCapabilities() {
    return { offscreenCanvas: typeof OffscreenCanvas !== 'undefined' };
}

// P5.4: lazy decode handshake with the main thread (keyed by requestId + name).
const decodeWaiters = new Map();

function requestDecode(requestId, name, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
        const key = `${requestId}:${name}`;
        const settle = (fn) => (value) => {
            clearTimeout(timer);
            decodeWaiters.delete(key);
            fn(value);
        };
        const timer = setTimeout(() => {
            decodeWaiters.delete(key);
            reject(new Error(`Timed out waiting for the main thread to decode '${name}'`));
        }, timeoutMs);

        decodeWaiters.set(key, { resolve: settle(resolve), reject: settle(reject) });
        self.postMessage({ type: 'REQUEST_DECODE', requestId, payload: { name } });
    });
}

function resolveDecode(data, isError) {
    const name = data?.payload?.name;
    const waiter = name ? decodeWaiters.get(`${data.requestId}:${name}`) : null;
    if (!waiter) return;
    if (isError) waiter.reject(new Error(data.payload?.message || `Could not decode '${name}'`));
    else waiter.resolve(data.payload);
}

function applyConfig(config = {}) {
    workerConfig = { ...workerConfig, ...config };
    if (workerConfig.logLevel) logger.setLevel(workerConfig.logLevel);
}

function normalizeInputRelPath(p) {
    return String(p || '').replace(/^\/+/, '').replace(/^inputs\//, '');
}

function getTemplateOption(templateObj, processorName, key, fallback = null) {
    const preProcessors = Array.isArray(templateObj?.preProcessors) ? templateObj.preProcessors : [];
    const pp = preProcessors.find((item) => item && item.name === processorName);
    const value = pp?.options?.[key];
    return value !== undefined && value !== null && value !== '' ? value : fallback;
}

async function fetchIfNeeded(val) {
    if (typeof val === 'string' && (val.startsWith('http://') || val.startsWith('https://'))) {
        try {
            const res = await fetch(val);
            if (!res.ok) throw new Error(`Failed to fetch ${val}: ${res.statusText}`);
            // If it's a JSON file (template), return text. Otherwise blob (marker image)
            const contentType = res.headers.get('content-type');
            if (contentType && contentType.includes('application/json')) return res.text();
            if (val.endsWith('.json')) return res.text();
            return res.blob();
        } catch (e) {
            logger.error(`Error fetching URL ${val}: ${e.message}`);
            throw e;
        }
    }
    return val;
}

/**
 * P6.1: inputs can be objects, JSON strings, File/Blob or ArrayBuffers.
 * A File used to stringify to "{}" and silently disable the template.
 */
async function readTextish(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') return value;
    if (typeof value.text === 'function') return await value.text();
    if (value instanceof ArrayBuffer) return new TextDecoder().decode(value);
    if (ArrayBuffer.isView(value)) return new TextDecoder().decode(value);
    return JSON.stringify(value);
}

async function injectJsonIfPresent(payloadKey, payload, targetPath) {
    const raw = payload?.[payloadKey];
    if (!raw) return null;
    const text = await readTextish(raw);
    if (text === null) return null;
    VFS.files.set(targetPath, text);
    try {
        return JSON.parse(text);
    } catch (_) {
        return null;
    }
}

async function runJob(data) {
    const { requestId, payload } = data;
    try {
        applyConfig(payload?.config || {});
        await runtime.init(workerConfig);

        // P5.4: decide from our own environment, not a handshake that may not
        // have happened yet (process() can be called without preload()).
        const lazyDecode = !workerCapabilities().offscreenCanvas;

        if (!self.cv) throw new Error("OpenCV failed to load. Please check network or config.");

        VFS.files.clear(); // also drops buffered CSV rows (P4.6)
        VFS.dirs.clear();
        // Reference Mats cached by the previous batch must be released too
        ImageUtils.clear_cache();

        // Inject Template (inline object, URL or text)
        let templateObj = null;
        if (payload.template) {
            const content = await fetchIfNeeded(payload.template);
            const contentStr = await readTextish(content);
            if (contentStr) {
                VFS.files.set('inputs/template.json', contentStr);
                try { templateObj = JSON.parse(contentStr); } catch (_) { templateObj = null; }
            }
        }

        // Optional per-run config / evaluation overrides
        await injectJsonIfPresent('tuningConfig', payload, 'inputs/config.json');
        const evaluationObj = await injectJsonIfPresent('evaluation', payload, 'inputs/evaluation.json');

        // P6.1: answer key assets, placed where the evaluation references them.
        if (payload.answerKeyCsv) {
            const rel = normalizeInputRelPath(
                evaluationObj?.options?.answer_key_csv_path
                || payload.answerKeyCsvName
                || 'answer_key.csv'
            );
            VFS.files.set(`inputs/${rel}`, await readTextish(await fetchIfNeeded(payload.answerKeyCsv)));
        }
        if (payload.answerKeyImage) {
            const rel = normalizeInputRelPath(
                evaluationObj?.options?.answer_key_image_path
                || payload.answerKeyImageName
                || 'answer_key.jpg'
            );
            VFS.files.set(`inputs/${rel}`, await fetchIfNeeded(payload.answerKeyImage));
        }

        // Inject Marker at the path declared by the template.
        // Default CropOnMarkers on in the backend whenever a marker is supplied
        // and the template did not explicitly disable it.
        if (payload.marker) {
            const content = await fetchIfNeeded(payload.marker);
            if (templateObj && payload.disableCropOnMarkers !== true) {
                if (!Array.isArray(templateObj.preProcessors)) templateObj.preProcessors = [];
                const hasMarkerPp = templateObj.preProcessors.some((pp) => pp && pp.name === 'CropOnMarkers');
                if (!hasMarkerPp) {
                    templateObj.preProcessors.push(createDefaultCropOnMarkers());
                    VFS.files.set('inputs/template.json', JSON.stringify(templateObj));
                    logger.info('[OMR] Enabled default CropOnMarkers preprocessor for provided marker.');
                }
            }
            const rawRel = getTemplateOption(templateObj, 'CropOnMarkers', 'relativePath', 'omr_marker.jpg');
            const markerRel = normalizeInputRelPath(
                Array.isArray(rawRel) ? (rawRel[0] || 'omr_marker.jpg') : rawRel
            );
            VFS.files.set(`inputs/${markerRel}`, content);
        }

        // Inject FeatureBasedAlignment reference image (excluded from grading)
        if (payload.reference) {
            const refRel = getTemplateOption(templateObj, 'FeatureBasedAlignment', 'reference', null);
            if (refRel) {
                VFS.files.set(
                    `inputs/${normalizeInputRelPath(refRel)}`,
                    await fetchIfNeeded(payload.reference)
                );
            } else {
                logger.warning('[OMR] A reference image was provided but the template declares no FeatureBasedAlignment reference path.');
            }
        }

        // Inject Images
        for (const f of payload.files || []) {
            // P5.4: legacy mode holds only a placeholder; pixels arrive per sheet.
            VFS.files.set(`inputs/${f.name}`, lazyDecode ? { lazyImage: true } : f.content);
        }

        const isAborted = () => abortedJobs.has(requestId);

        // Run
        const processResults = await process_dir("inputs", "inputs", {
            output_dir: "outputs",
            setLayout: payload.setLayout || false,
            includeOutputImages: payload.config?.includeOutputImages || false,
            // P4.5: stream every sheet to the UI as it completes
            onProgress: ({ completed, total, result }) => {
                self.postMessage({ type: 'PROGRESS', requestId, payload: { completed, total, result } });
            },
            isAborted,
            streamOnly: Boolean(payload.config?.streamOnly),
            enableShowImage: Boolean(payload.config?.enableShowImage),
            outputImageFormat: payload.config?.outputImageFormat === 'blob' ? 'blob' : 'base64',
            quality: payload.quality || null,
            // P5.4: replace each placeholder with the main thread's pre-decode.
            beforeFile: lazyDecode
                ? async (filePath) => {
                    const fileName = filePath.split('/').pop();
                    const decoded = await requestDecode(requestId, fileName);
                    VFS.files.set(filePath, { rawGray: decoded.rawGray });
                }
                : null
        });

        if (isAborted()) {
            logger.info('Batch aborted; worker stays warm.');
            self.postMessage({ type: 'ABORTED', requestId });
            return;
        }

        // Gather generated CSVs (previously computed and then dropped)
        const csvFiles = {};
        for (const [path, content] of VFS.files.entries()) {
            if (path.startsWith('outputs/') && path.endsWith('.csv')) {
                csvFiles[path] = content;
            }
        }

        const results = Array.isArray(processResults) ? processResults : [];

        // P5.4: transfer preview pixel buffers instead of copying them.
        const transferables = [];
        for (const item of results) {
            for (const key of ['markedImage', 'layoutImage']) {
                if (item?.[key]?.__omrRaw && item[key].buffer) transferables.push(item[key].buffer);
            }
        }

        logger.info("Processing complete. Sending results to main thread.");
        self.postMessage({
            type: 'DONE',
            requestId,
            payload: {
                results,
                csvFiles
            }
        }, transferables);
    } catch (error) {
        self.postMessage({
            type: 'ERROR',
            requestId,
            payload: { message: error?.message || String(error) }
        });
    } finally {
        abortedJobs.delete(requestId);
    }
}

async function runDetectMarkers(data) {
    const { requestId, payload } = data;
    try {
        applyConfig(payload?.config || {});
        await runtime.init(workerConfig);
        if (!self.cv) throw new Error('OpenCV failed to load.');

        VFS.files.clear();
        VFS.dirs.clear();
        ImageUtils.clear_cache();

        const sheetName = payload?.imageName || 'sheet.jpg';
        const markerName = payload?.markerName || 'omr_marker.jpg';
        const lazyDecode = !workerCapabilities().offscreenCanvas;

        VFS.files.set(`inputs/${markerName}`, await fetchIfNeeded(payload.marker));
        VFS.files.set(`inputs/${sheetName}`, lazyDecode ? { lazyImage: true } : await fetchIfNeeded(payload.image));

        if (lazyDecode) {
            const decoded = await requestDecode(requestId, sheetName);
            VFS.files.set(`inputs/${sheetName}`, { rawGray: decoded.rawGray });
        }

        const tuningConfig = structuredClone(CONFIG_DEFAULTS);
        const markerOpts = {
            relativePath: markerName,
            ...(payload?.options || {}),
        };

        const detection = await MatScope.runAsync(async (scope) => {
            const rawImg = scope.track(await ImageUtils.get_image_by_name(`inputs/${sheetName}`, {
                maxDim: tuningConfig.dimensions.max_decode_dimension,
            }));
            if (!rawImg || rawImg.isDeleted()) {
                throw new Error('Could not decode sheet image for marker detection.');
            }

            // Match apply_preprocessors when CropOnMarkers is active: keep the
            // full decoded sheet resolution (capped at max_decode_dimension)
            // rather than shrinking an uncropped sheet into post-crop pageDimensions.
            const maxDec = tuningConfig.dimensions.max_decode_dimension || ImageUtils.DEFAULT_MAX_DECODE_DIMENSION;
            const { boxW: baseW, boxH: baseH } = ImageUtils.compute_processing_box(
                tuningConfig,
                payload?.pageDimensions ? { page_dimensions: payload.pageDimensions } : null
            );
            const boxW = Math.max(baseW, Math.min(rawImg.cols, maxDec));
            const boxH = Math.max(baseH, Math.min(rawImg.rows, maxDec));
            const fit = ImageUtils.fit_dimensions(rawImg.cols, rawImg.rows, boxW, boxH);
            const workImg = scope.track(ImageUtils.resize_util(rawImg, fit.width, fit.height));
            const gray = workImg.channels() === 1 ? workImg : scope.track(ImageUtils.to_gray(workImg));

            const mockOps = {
                tuning_config: tuningConfig,
                processing_dimensions: { width: gray.cols, height: gray.rows },
            };
            const processor = new CropOnMarkers(markerOpts, null, mockOps);
            try {
                const res = await processor.detectMarkers(gray, {
                    includeWarped: Boolean(payload?.includeWarped),
                });
                let warpedImage = null;
                if (res.warpedMat) {
                    scope.track(res.warpedMat);
                    warpedImage = await ImageUtils.matToBlob(res.warpedMat, { maxWidth: 1640 });
                }
                const { warpedMat: _unused, ...clean } = res;
                return { ...clean, warpedImage };
            } finally {
                processor.dispose();
            }
        });

        self.postMessage({
            type: 'DETECT_MARKERS_DONE',
            requestId,
            payload: detection,
        });
    } catch (error) {
        self.postMessage({
            type: 'ERROR',
            requestId,
            payload: { message: error?.message || String(error) },
        });
    }
}

async function runWarpQuad(data) {
    const { requestId, payload } = data;
    try {
        applyConfig(payload?.config || {});
        await runtime.init(workerConfig);
        if (!self.cv) throw new Error('OpenCV failed to load.');

        VFS.files.clear();
        VFS.dirs.clear();
        ImageUtils.clear_cache();

        const sheetName = payload?.imageName || 'sheet.jpg';
        const lazyDecode = !workerCapabilities().offscreenCanvas;
        VFS.files.set(`inputs/${sheetName}`, lazyDecode ? { lazyImage: true } : await fetchIfNeeded(payload.image));

        if (lazyDecode) {
            const decoded = await requestDecode(requestId, sheetName);
            VFS.files.set(`inputs/${sheetName}`, { rawGray: decoded.rawGray });
        }

        const corners = payload?.corners;
        if (!Array.isArray(corners) || corners.length !== 4) {
            throw new Error('warpToQuad requires 4 corner points [TL, TR, BL, BR].');
        }

        const tuningConfig = structuredClone(CONFIG_DEFAULTS);
        const result = await MatScope.runAsync(async (scope) => {
            const rawImg = scope.track(await ImageUtils.get_image_by_name(`inputs/${sheetName}`, {
                maxDim: tuningConfig.dimensions.max_decode_dimension,
            }));
            if (!rawImg || rawImg.isDeleted()) {
                throw new Error('Could not decode sheet image for cropping.');
            }
            const pts = corners.map((c) => ({
                x: Number(c.normCx) * rawImg.cols,
                y: Number(c.normCy) * rawImg.rows,
            }));
            const warped = scope.track(ImageUtils.four_point_transform(rawImg, pts));
            if (!warped || warped.empty()) {
                throw new Error('Marker boundary quad is degenerate; adjust the 4 corners before cropping.');
            }
            const width = warped.cols;
            const height = warped.rows;
            const warpedImage = await ImageUtils.matToBlob(warped, { maxWidth: 2400 });
            return { warpedImage, width, height };
        });

        self.postMessage({
            type: 'WARP_QUAD_DONE',
            requestId,
            payload: result,
        });
    } catch (error) {
        self.postMessage({
            type: 'ERROR',
            requestId,
            payload: { message: error?.message || String(error) },
        });
    }
}

// Serialize jobs so concurrent process() calls never share VFS state.
let jobChain = Promise.resolve();

self.onmessage = (e) => {
    const data = e.data || {};

    // P4.5: cancel cooperatively, without terminating the worker.
    if (data.command === 'ABORT') {
        if (data.requestId) abortedJobs.add(data.requestId);
        return;
    }

    // P5.4: the main thread answered a lazy decode request.
    if (data.type === 'DECODE_RESULT') {
        resolveDecode(data, false);
        return;
    }
    if (data.type === 'DECODE_ERROR') {
        resolveDecode(data, true);
        return;
    }

    // P4.3: warm up OpenCV while the user is still framing the first photo.
    if (data.command === 'INIT') {
        applyConfig(data.payload?.config || {});
        runtime.init(workerConfig)
            .then(() => self.postMessage({
                type: 'INIT_DONE',
                requestId: data.requestId,
                payload: { capabilities: workerCapabilities() }
            }))
            .catch((err) => self.postMessage({
                type: 'ERROR',
                requestId: data.requestId,
                payload: { message: err?.message || String(err) }
            }));
        return;
    }

    if (data.command === 'DETECT_MARKERS') {
        jobChain = jobChain.then(() => runDetectMarkers(data)).catch(() => {});
        return;
    }
    if (data.command === 'WARP_QUAD') {
        jobChain = jobChain.then(() => runWarpQuad(data)).catch(() => {});
        return;
    }

    if (data.command !== 'START') return;
    jobChain = jobChain.then(() => runJob(data)).catch(() => {});
};
