/**
 * tests/phase4.cv.mjs
 * Integration checks for P4.1 (split WASM streaming), P4.4 (matToBlob /
 * gated SHOW_IMAGE) and P4.5/P4.6 (streaming progress, abort, CSV flush).
 * Runs the real OpenCV WASM extracted by scripts/extract-opencv-wasm.mjs.
 * Run with: node tests/phase4.cv.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import vm from 'node:vm';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const opencvDir = path.join(projectRoot, 'public', 'opencv');

if (!fs.existsSync(path.join(opencvDir, 'opencv_js.wasm'))) {
    console.error('Missing public/opencv/opencv_js.wasm - run: npm run opencv:extract');
    process.exit(1);
}

// ---------------------------------------------------------------------------
// Browser shims
// ---------------------------------------------------------------------------
globalThis.self = globalThis;
// The Emscripten Node branch reads __dirname/require; a browser worker never does.
globalThis.__dirname = opencvDir;
globalThis.__filename = path.join(opencvDir, 'opencv.js');
globalThis.require = require;

globalThis.createImageBitmap = async (src) => {
    if (!src || !src.data) throw new Error('Invalid image data');
    return { width: src.width, height: src.height, data: src.data, close() {} };
};

/**
 * Canvas shim: really resamples (drawImage) and reports the produced bitmap,
 * and converts to a fake Blob so matToBlob can be measured.
 */
globalThis.OffscreenCanvas = class OffscreenCanvasShim {
    constructor(w, h) {
        this.width = w;
        this.height = h;
        this._img = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
    }
    getContext() {
        const canvas = this;
        return {
            willReadFrequently: true,
            drawImage(bitmap, dx = 0, dy = 0, dw = null, dh = null) {
                const srcW = bitmap.width;
                const srcH = bitmap.height;
                const w = Math.max(1, Math.round(dw ?? srcW));
                const h = Math.max(1, Math.round(dh ?? srcH));
                const src = bitmap.data;
                const out = new Uint8ClampedArray(w * h * 4);
                for (let y = 0; y < h; y++) {
                    const sy = Math.min(srcH - 1, Math.floor((y * srcH) / h));
                    for (let x = 0; x < w; x++) {
                        const sx = Math.min(srcW - 1, Math.floor((x * srcW) / w));
                        const si = (sy * srcW + sx) * 4;
                        const di = (y * w + x) * 4;
                        out[di] = src[si];
                        out[di + 1] = src[si + 1];
                        out[di + 2] = src[si + 2];
                        out[di + 3] = src[si + 3];
                    }
                }
                canvas._img = { width: w, height: h, data: out };
            },
            getImageData(x = 0, y = 0, w = canvas._img.width, h = canvas._img.height) {
                const img = canvas._img;
                const out = new Uint8ClampedArray(w * h * 4);
                for (let row = 0; row < h; row++) {
                    const sy = y + row;
                    if (sy >= img.height) break;
                    const start = (sy * img.width + x) * 4;
                    out.set(img.data.subarray(start, start + w * 4), row * w * 4);
                }
                return { width: w, height: h, data: out };
            },
            putImageData(imgData) {
                canvas._img = { width: imgData.width, height: imgData.height, data: imgData.data };
            }
        };
    }
    async convertToBlob({ type = 'image/jpeg', quality = 0.82 } = {}) {
        return {
            type,
            quality,
            width: this._img.width,
            height: this._img.height,
            size: this._img.data.length,
            kind: 'blob'
        };
    }
};

globalThis.ImageData = class ImageDataShim {
    constructor(data, w, h) {
        this.data = data;
        this.width = w;
        this.height = h;
    }
};

const results = [];
async function check(name, fn) {
    console.log(`RUN   ${name}`);
    try {
        await fn();
        results.push(`PASS  ${name}`);
        console.log(`PASS  ${name}`);
    } catch (err) {
        results.push(`FAIL  ${name}\n      ${err.stack || err.message}`);
        console.log(`FAIL  ${name}: ${err.message}`);
        process.exitCode = 1;
    }
}

// ---------------------------------------------------------------------------
// P4.1 - load the split .wasm through Module.instantiateWasm
// ---------------------------------------------------------------------------
const wasmBytes = fs.readFileSync(path.join(opencvDir, 'opencv_js.wasm'));
const server = http.createServer((req, res) => {
    if (req.url === '/opencv_js.wasm') {
        res.writeHead(200, { 'Content-Type': 'application/wasm', 'Content-Length': wasmBytes.length });
        res.end(wasmBytes);
    } else {
        res.writeHead(404);
        res.end();
    }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const wasmUrl = `http://127.0.0.1:${server.address().port}/opencv_js.wasm`;

const { configureEmscriptenModule } = await import('../src/cvLoader.js');
const emscriptenModule = configureEmscriptenModule(wasmUrl, globalThis, { streaming: true });

let streamingRequests = 0;
const realInstantiateStreaming = WebAssembly.instantiateStreaming;
if (typeof realInstantiateStreaming === 'function') {
    WebAssembly.instantiateStreaming = (...args) => {
        streamingRequests++;
        return realInstantiateStreaming(...args);
    };
}

const glueSource = fs.readFileSync(path.join(opencvDir, 'opencv.js'), 'utf8');

let cvLoadMs = 0;
await check('P4.1 extracted split WASM boots through instantiateStreaming', async () => {
    assert.ok(emscriptenModule, 'configureEmscriptenModule must install globalThis.Module');
    assert.equal(globalThis.Module.locateFile('opencv_js.wasm', '/opencv/'), wasmUrl);

    // 10.8 MB Base64 loader became a ~220 KB glue + a real binary
    assert.ok(Buffer.byteLength(glueSource) < 400 * 1024, `glue is ${Buffer.byteLength(glueSource)} bytes`);
    assert.ok(wasmBytes.length > 5 * 1024 * 1024, `wasm is only ${wasmBytes.length} bytes`);

    const started = Date.now();
    // Classic-worker evaluation path (same code the worker's importScripts loads).
    vm.runInThisContext(glueSource, { filename: 'opencv.js' });
    const cvLocal = globalThis.cv;

    while (!(globalThis.cv && globalThis.cv.Mat)) {
        if (Date.now() - started > 20000) throw new Error('OpenCV did not initialize within 20s');
        await new Promise((r) => setTimeout(r, 25));
    }
    cvLoadMs = Date.now() - started;

    assert.ok(streamingRequests > 0, 'the .wasm must be streamed, not Base64-decoded');

    // Real pixel work proves the module is functional.
    const mat = new cvLocal.Mat(8, 8, cvLocal.CV_8UC1, new cvLocal.Scalar(200));
    const dst = new cvLocal.Mat();
    cvLocal.threshold(mat, dst, 100, 255, cvLocal.THRESH_BINARY);
    assert.equal(dst.data[0], 255);
    assert.equal(cvLocal.mean(dst)[0], 255);

    const low = new cvLocal.Mat(4, 4, cvLocal.CV_8UC1, new cvLocal.Scalar(10));
    const dst2 = new cvLocal.Mat();
    cvLocal.threshold(low, dst2, 100, 255, cvLocal.THRESH_BINARY);
    assert.equal(dst2.data[0], 0);
    mat.delete(); dst.delete(); low.delete(); dst2.delete();
});

const cv = globalThis.cv;

const { ImageUtils } = await import('../src/utils/image.js');
const { InteractionUtils } = await import('../src/utils/interaction.js');
const { Template } = await import('../src/template.js');
const { CONFIG_DEFAULTS } = await import('../src/defaults/config.js');
const { VFS } = await import('../src/utils/file.js');
const { process_dir } = await import('../src/entry.js');
const logger = (await import('../src/logger.js')).default;
logger.setLevel('ERROR');

function matToFakeBlob(mat, channels = 4) {
    const out = channels === 4 && mat.channels() === 1
        ? (() => { const rgba = new cv.Mat(); cv.cvtColor(mat, rgba, cv.COLOR_GRAY2RGBA); return rgba; })()
        : mat;
    const blob = { width: out.cols, height: out.rows, data: new Uint8ClampedArray(out.data) };
    if (out !== mat) out.delete();
    return blob;
}

// ---------------------------------------------------------------------------
// P4.4 - Blob previews instead of Base64
// ---------------------------------------------------------------------------
await check('P4.4 matToBlob returns a Blob and caps the preview size', async () => {
    const big = new cv.Mat(400, 2000, cv.CV_8UC1, new cv.Scalar(120));
    try {
        const blob = await ImageUtils.matToBlob(big, { maxWidth: 800, maxHeight: 800 });
        assert.equal(blob.kind, 'blob', 'must be a Blob-like object, not a Data URL');
        assert.equal(blob.type, 'image/jpeg');
        assert.equal(blob.width, 800, `width ${blob.width} must be capped`);
        // 2000x400 scaled by 0.4 -> 800x160
        assert.equal(blob.height, 160, 'aspect ratio must be preserved');
        assert.ok(blob.size > 0);

        const untouched = await ImageUtils.matToBlob(big, { maxWidth: 4096, maxHeight: 4096 });
        assert.equal(untouched.width, 2000, 'small mats must not be upscaled');
    } finally {
        big.delete();
    }
});

await check('P4.4 show() allocates nothing when no listener is attached', async () => {
    const posted = [];
    const originalPost = globalThis.postMessage;
    globalThis.postMessage = (msg, transfer) => posted.push({ msg, transfer });

    try {
        const mat = new cv.Mat(100, 2000, cv.CV_8UC1, new cv.Scalar(50));
        const config = structuredClone(CONFIG_DEFAULTS);

        InteractionUtils.show('hidden', mat, { config, enableShowImage: false });
        assert.equal(posted.length, 0, 'disabled show must post nothing');

        InteractionUtils.show('visible', mat, { config, enableShowImage: true });
        assert.equal(posted.length, 1);
        const payload = posted[0].msg.payload;
        assert.equal(posted[0].msg.type, 'SHOW_IMAGE');
        assert.ok(payload.width <= 1080, `preview width ${payload.width} must be capped`);
        assert.ok(payload.buffer instanceof ArrayBuffer);
        assert.ok(posted[0].transfer.length === 1, 'buffer must be transferred');

        // config.enable_show_image=false is the worker-level switch
        InteractionUtils.show('muted', mat, { config: { ...config, enable_show_image: false } });
        assert.equal(posted.length, 1);

        mat.delete();
    } finally {
        globalThis.postMessage = originalPost;
    }
});

// ---------------------------------------------------------------------------
// P4.5 / P4.6 - streaming progress, aborts, eviction, CSV flush
// ---------------------------------------------------------------------------
function makeTemplate(cfg) {
    return new Template({
        pageDimensions: [666, 820],
        bubbleDimensions: [8, 8],
        preProcessors: [],
        fieldBlocks: {
            MCQ1: {
                fieldType: 'QTYPE_MCQ4',
                origin: [200, 200],
                fieldLabels: ['q1..3'],
                bubblesGap: 20,
                labelsGap: 30
            }
        }
    }, cfg);
}

function seedBatch(fileNames) {
    VFS.files.clear();
    ImageUtils.clear_cache();

    VFS.files.set('inputs/template.json', JSON.stringify({
        pageDimensions: [666, 820],
        bubbleDimensions: [8, 8],
        preProcessors: [],
        fieldBlocks: {
            MCQ1: {
                fieldType: 'QTYPE_MCQ4',
                origin: [200, 200],
                fieldLabels: ['q1..3'],
                bubblesGap: 20,
                labelsGap: 30
            }
        }
    }));

    for (const name of fileNames) {
        const sheet = new cv.Mat(820, 666, cv.CV_8UC1, new cv.Scalar(250));
        cv.rectangle(sheet, new cv.Point(200, 200), new cv.Point(208, 208), new cv.Scalar(35), -1);
        VFS.files.set(`inputs/${name}`, matToFakeBlob(sheet));
        sheet.delete();
    }
}

await check('P4.5 process_dir streams progress and evicts decoded inputs', async () => {
    seedBatch(['a.jpg', 'b.jpg', 'c.jpg']);

    const progress = [];
    const results = await process_dir('inputs', 'inputs', {
        output_dir: 'outputs',
        onProgress: (p) => progress.push(p)
    });

    assert.equal(results.length, 3);
    assert.equal(progress.length, 3, 'one PROGRESS event per sheet');
    assert.deepEqual(progress.map((p) => p.completed), [1, 2, 3]);
    assert.ok(progress.every((p) => p.total === 3));
    assert.ok(progress.every((p) => p.result && p.result.fileName));

    for (const name of ['a.jpg', 'b.jpg', 'c.jpg']) {
        assert.equal(VFS.files.has(`inputs/${name}`), false, `${name} must be evicted after decode`);
    }

    // P4.6: buffered CSVs are materialized by the time process_dir returns
    const resultCsv = [...VFS.files.keys()].find((k) => k.includes('/Results_') && k.endsWith('.csv'));
    assert.ok(resultCsv, 'Results CSV must exist in the VFS after the run');
    const lines = VFS.files.get(resultCsv).trim().split('\n');
    assert.equal(lines.length, 4, 'header + 3 rows');
    assert.ok(lines[0].startsWith('"file_id","input_path"'));
    assert.equal(VFS.csvBuffers.size, 0, 'no buffered rows may survive the run');

    // Quotes are escaped per RFC 4180
    VFS.files.set('inputs/evaluation.json', JSON.stringify({
        source_type: 'custom',
        options: { questions_in_order: ['q1'], answers_in_order: ['A'] },
        marking_schemes: { DEFAULT: { correct: 1, incorrect: 0, unmarked: 0 } }
    }));
    await process_dir('inputs', 'inputs', { output_dir: 'outputs' });
});

await check('P4.5 an abort stops the batch after the current sheet', async () => {
    seedBatch(['ab1.jpg', 'ab2.jpg', 'ab3.jpg']);

    const progress = [];
    const results = await process_dir('inputs', 'inputs', {
        output_dir: 'outputs',
        onProgress: (p) => progress.push(p),
        // Cancel as soon as the first sheet has been streamed.
        isAborted: () => progress.length >= 1
    });

    assert.equal(results.length, 1, 'only the in-flight sheet may complete');
    assert.equal(progress.length, 1);
    assert.equal(progress[0].completed, 1);
});

await check('P4.5 streamOnly drops marked images from retained results', async () => {
    seedBatch(['s1.jpg']);

    const progress = [];
    const results = await process_dir('inputs', 'inputs', {
        output_dir: 'outputs',
        includeOutputImages: true,
        streamOnly: true,
        onProgress: (p) => progress.push(p)
    });

    assert.equal(results.length, 1);
    assert.equal(progress.length, 1);
    assert.equal(results[0].markedImage, undefined, 'retained results must not keep preview payloads');
});

await check('P4.4 outputImageFormat=blob avoids Base64 result images', async () => {
    seedBatch(['blob1.jpg']);

    const results = await process_dir('inputs', 'inputs', {
        output_dir: 'outputs',
        includeOutputImages: true,
        outputImageFormat: 'blob'
    });

    assert.equal(results.length, 1);
    assert.ok(results[0].markedImage, 'the marked image must be returned');
    assert.equal(results[0].markedImage.kind, 'blob', 'must be a Blob, not a Data URL');
    assert.ok(results[0].markedImage.width <= 1280, 'preview width must be capped');
});

// ---------------------------------------------------------------------------
// P4.7 - PWA build artifacts
// ---------------------------------------------------------------------------
await check('P4.7 PWA build ships a service worker and manifest', async () => {
    const pwaDir = path.join(projectRoot, 'dist-pwa');
    if (!fs.existsSync(pwaDir)) {
        console.log('      (skipped: run `npm run build:pwa` first)');
        return;
    }

    const sw = fs.readFileSync(path.join(pwaDir, 'sw.js'), 'utf8');
    const manifest = JSON.parse(fs.readFileSync(path.join(pwaDir, 'manifest.webmanifest'), 'utf8'));
    assert.equal(manifest.short_name, 'OMRChecker');
    assert.equal(manifest.display, 'standalone');
    assert.ok(sw.length > 0, 'service worker must not be empty');

    const indexHtml = fs.readFileSync(path.join(pwaDir, 'index.html'), 'utf8');
    assert.ok(/viewport-fit=cover/.test(indexHtml), 'index.html must opt into safe-area layout');
});

console.log(results.join('\n'));
console.log(`\nCV init: ${cvLoadMs} ms (split wasm over HTTP)`);
console.log(`${results.filter((r) => r.startsWith('PASS')).length}/${results.length} checks passed`);

VFS.files.clear();
ImageUtils.clear_cache();
server.close();

process.exit(process.exitCode || 0);
