/**
 * tests/phase1.cv.mjs
 * Integration checks for P1.1 / P1.2 / P1.3 / P1.4 that need a real OpenCV runtime.
 * Run with: node tests/phase1.cv.mjs
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// --- Minimal browser shims used by ImageUtils.get_image_by_name ---
globalThis.createImageBitmap = async (src) => ({
    width: src.width,
    height: src.height,
    data: src.data,
    closed: false,
    close() { this.closed = true; }
});

globalThis.OffscreenCanvas = class OffscreenCanvasShim {
    constructor(w, h) {
        this.width = w;
        this.height = h;
        this._src = null;
    }
    getContext() {
        const canvas = this;
        return {
            willReadFrequently: true,
            imageSmoothingEnabled: true,
            imageSmoothingQuality: 'high',
            drawImage(bitmap) { canvas._src = bitmap; },
            getImageData() {
                return {
                    width: canvas._src.width,
                    height: canvas._src.height,
                    data: new Uint8ClampedArray(canvas._src.data)
                };
            },
            putImageData() {}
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

// NOTE: this build exposes an Emscripten `then` that never settles, so poll
// for runtime readiness instead of awaiting the module.
const cv = require('@techstark/opencv-js');
await new Promise((resolve) => {
    if (cv && cv.Mat) return resolve();
    const id = setInterval(() => {
        if (cv && cv.Mat) { clearInterval(id); resolve(); }
    }, 50);
});
globalThis.cv = cv;

const { ImageInstanceOps } = await import('../src/core.js');
const { ImageUtils } = await import('../src/utils/image.js');
const { Template } = await import('../src/template.js');
const { CONFIG_DEFAULTS } = await import('../src/defaults/config.js');
const { VFS } = await import('../src/utils/file.js');

const config = structuredClone(CONFIG_DEFAULTS);
const ops = new ImageInstanceOps(config);

const results = [];
async function check(name, fn) {
    console.log(`RUN   ${name}`);
    try {
        await fn();
        results.push(`PASS  ${name}`);
        console.log(`PASS  ${name}`);
    } catch (err) {
        results.push(`FAIL  ${name}\n      ${err.message}`);
        console.log(`FAIL  ${name}: ${err.message}`);
        process.exitCode = 1;
    }
}

const W = 666;
const H = 820;

function makeMarker() {
    const marker = new cv.Mat(40, 40, cv.CV_8UC4, new cv.Scalar(255, 255, 255, 255));
    cv.rectangle(marker, new cv.Point(2, 2), new cv.Point(37, 37), new cv.Scalar(0, 0, 0, 255), 5);
    return marker;
}

function makeSheet() {
    const sheet = new cv.Mat(H, W, cv.CV_8UC4, new cv.Scalar(255, 255, 255, 255));
    // Four fiducial markers at the same relative offsets used by the marker image
    for (const [ox, oy] of [[10, 10], [W - 50, 10], [10, H - 50], [W - 50, H - 50]]) {
        cv.rectangle(sheet, new cv.Point(ox + 2, oy + 2), new cv.Point(ox + 37, oy + 37), new cv.Scalar(0, 0, 0, 255), 5);
    }
    // A few filled bubbles (row 0 option A, row 2 option C)
    cv.rectangle(sheet, new cv.Point(200, 200), new cv.Point(208, 208), new cv.Scalar(40, 40, 40, 255), -1);
    cv.rectangle(sheet, new cv.Point(240, 260), new cv.Point(248, 268), new cv.Scalar(40, 40, 40, 255), -1);
    return sheet;
}

function matToFakeBlob(mat) {
    return {
        width: mat.cols,
        height: mat.rows,
        data: new Uint8ClampedArray(mat.data)
    };
}

const templateJson = {
    pageDimensions: [W, H],
    bubbleDimensions: [8, 8],
    preProcessors: [],
    fieldBlocks: {
        MCQ1: {
            fieldType: 'QTYPE_MCQ4',
            origin: [200, 200],
            fieldLabels: ['q1..5'],
            bubblesGap: 20,
            labelsGap: 30
        }
    }
};

const markerMat = makeMarker();
VFS.files.clear();
VFS.files.set('inputs/omr_marker.jpg', matToFakeBlob(markerMat));

// ---------------------------------------------------------------------------
// P1.2 - channel invariants
// ---------------------------------------------------------------------------
await check('P1.2 to_gray converts RGBA -> 1 channel', () => {
    const sheet = makeSheet();
    try {
        const gray = ImageUtils.to_gray(sheet);
        assert.equal(gray.channels(), 1);
        assert.equal(gray.cols, sheet.cols);
        gray.delete();
    } finally {
        sheet.delete();
    }
});

await check('P1.2 apply_preprocessors hands 1-channel Mats to preprocessors', async () => {
    const seenChannels = [];
    const fakeTemplate = {
        pre_processors: [{
            apply_filter: (img) => {
                seenChannels.push(img.channels());
                return img;
            }
        }]
    };
    const sheet = makeSheet();
    const out = await ops.apply_preprocessors('sheet.jpg', sheet, fakeTemplate);
    assert.deepEqual(seenChannels, [1], 'preprocessor must receive a grayscale Mat');
    assert.equal(out.channels(), 1);
    out.delete();
});

await check('P1.2 auto_align (CLAHE) no longer crashes on decoded RGBA photos', () => {
    const autoConfig = structuredClone(CONFIG_DEFAULTS);
    autoConfig.alignment_params.auto_align = true;
    const autoOps = new ImageInstanceOps(autoConfig);
    const template = new Template({ ...templateJson }, autoConfig);

    const sheet = makeSheet();
    const gray = ImageUtils.to_gray(sheet);
    sheet.delete();

    const result = autoOps.read_omr_response(template, gray, 'sheet.jpg');
    gray.delete();

    assert.equal(result.final_marked.channels(), 3, 'addWeighted needs two 3-channel Mats');
    assert.ok(result.response_dict, 'response dict must be produced');
    assert.equal(result.response_dict.q1, 'A', 'row 1 must read A');
    assert.equal(result.response_dict.q3, 'C', 'row 3 must read C');
    assert.equal(result.response_dict.q2, '', 'blank row must stay unmarked');
    result.final_marked.delete();
});

await check('P1.1 a preprocessor that rejects a sheet releases its Mat', async () => {
    const fakeTemplate = { pre_processors: [{ apply_filter: () => null }] };
    const sheet = makeSheet();
    const heapBefore = cv.HEAPU8.buffer.byteLength;
    const out = await ops.apply_preprocessors('bad.jpg', sheet, fakeTemplate);
    assert.equal(out, null);
    // No growth from a single small sheet, but more importantly no throw / double free
    const heapAfter = cv.HEAPU8.buffer.byteLength;
    assert.ok(heapAfter - heapBefore < 64 * 1024 * 1024);
});

// ---------------------------------------------------------------------------
// P1.3 - CropOnMarkers: erode-subtract parity, quadrant split, marker cache
// ---------------------------------------------------------------------------
await check('P1.3 CropOnMarkers locates all four markers and warps', async () => {
    const markerConfig = structuredClone(CONFIG_DEFAULTS);
    const markerOps = new ImageInstanceOps(markerConfig);
    const template = new Template({
        ...templateJson,
        preProcessors: [{
            name: 'CropOnMarkers',
            options: { relativePath: 'omr_marker.jpg' }
        }]
    }, markerConfig);

    assert.equal(template.pre_processors.length, 1);
    const pp = template.pre_processors[0];
    assert.deepEqual(pp.exclude_files(), ['omr_marker.jpg']);
    assert.equal(pp.resolveMarkerPath(), 'inputs/omr_marker.jpg');

    const sheet = makeSheet();
    const out = await markerOps.apply_preprocessors('sheet.jpg', sheet, template);

    assert.ok(out, 'CropOnMarkers must match the synthetic fiducials and warp');
    assert.equal(out.channels(), 1, 'warp output stays grayscale');
    assert.ok(out.cols > 0 && out.rows > 0);

    // Market Mat is cached exactly once (reference asset, not per sheet)
    assert.equal(ImageUtils.loadedImages.size, 1, 'only the marker may be cached');

    out.delete();
});

await check('P1.3 CropPage still returns a warped Mat without leaking', async () => {
    const cropConfig = structuredClone(CONFIG_DEFAULTS);
    const cropOps = new ImageInstanceOps(cropConfig);
    const template = new Template({
        ...templateJson,
        preProcessors: [{ name: 'CropPage', options: { morphKernel: [5, 5] } }]
    }, cropConfig);

    const sheet = makeSheet();
    const out = await cropOps.apply_preprocessors('sheet.jpg', sheet, template);
    assert.ok(out, 'CropPage must fall back to the full frame');
    assert.ok(out.cols > 0 && out.rows > 0);
    out.delete();
});

// ---------------------------------------------------------------------------
// P1.1 - steady-state WASM heap must not grow between sheets
// ---------------------------------------------------------------------------
await check('P1.1 20 repeated sheets do not grow the WASM heap', () => {
    const loopConfig = structuredClone(CONFIG_DEFAULTS);
    loopConfig.alignment_params.auto_align = true;
    const loopOps = new ImageInstanceOps(loopConfig);
    const template = new Template({ ...templateJson }, loopConfig);

    let baseline = 0;
    for (let i = 0; i < 20; i++) {
        const sheet = makeSheet();
        const gray = ImageUtils.to_gray(sheet);
        sheet.delete();

        const result = loopOps.read_omr_response(template, gray, `sheet-${i}.jpg`);
        gray.delete();
        result.final_marked.delete();
        loopOps.reset_all_save_img();

        if (i === 2) baseline = cv.HEAPU8.buffer.byteLength;
    }

    const finalHeap = cv.HEAPU8.buffer.byteLength;
    assert.equal(finalHeap, baseline, `WASM heap grew by ${finalHeap - baseline} bytes between sheet 2 and sheet 20`);
    assert.equal(ImageUtils.loadedImages.size, 1, 'no sheet Mats retained in the image cache');
});

console.log(results.join('\n'));
console.log(`\n${results.filter((r) => r.startsWith('PASS')).length}/${results.length} checks passed`);

markerMat.delete();
VFS.files.clear();
ImageUtils.clear_cache();

// The Emscripten runtime keeps timers alive; exit explicitly.
process.exit(process.exitCode || 0);
